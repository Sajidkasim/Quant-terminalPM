using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text.Json;
using QuantConnect;
using QuantConnect.Algorithm;
using QuantConnect.Data;
using QuantConnect.Orders;
using QuantConnect.Orders.Fees;
using QuantConnect.Orders.Fills;
using QuantConnect.Securities;
using QuantConnect.Util;

namespace Primus.Backtests;

public sealed class PrimusReplay : QCAlgorithm
{
    private ReplayInput _input;
    private Symbol _symbol;
    private readonly List<ReplayFill> _fills = new();
    private int _activeSide;
    private decimal _stop;
    private bool _atBreakeven;

    public override void Initialize()
    {
        _input = JsonSerializer.Deserialize<ReplayInput>(File.ReadAllText(
            Path.Combine(Environment.GetEnvironmentVariable("PRIMUS_LEAN_INPUT"), "orders.json")));
        SetTimeZone(TimeZones.NewYork);
        SetStartDate(DateTime.ParseExact(_input.Start, "yyyyMMdd", CultureInfo.InvariantCulture));
        SetEndDate(DateTime.ParseExact(_input.End, "yyyyMMdd", CultureInfo.InvariantCulture));
        SetCash(_input.AccountSize);
        var asset = AddData<PrimusSecond>("QQQ", Resolution.Second, TimeZones.NewYork, fillForward: false);
        _symbol = asset.Symbol;
        // Primus applies one fixed buying-power cap per trade. Do not layer a margin model on top.
        asset.SetBuyingPowerModel(new NullBuyingPowerModel());
        asset.SetFeeModel(new ConstantFeeModel(0));
        asset.SetFillModel(new PrimusFillModel());
        SetBenchmark(_ => 1m);
    }

    public override void OnData(Slice data)
    {
        if (!data.Get<PrimusSecond>().TryGetValue(_symbol, out var bar) || !_input.Plans.TryGetValue(bar.Time.ToString("yyyyMMdd"), out var plan))
            return;

        var second = (int)(bar.Time.TimeOfDay - TimeSpan.FromHours(9.5)).TotalSeconds;
        if (second == plan.Entry)
        {
            if (_activeSide != 0 || bar.Open != plan.Price)
                throw new InvalidOperationException("Unexpected position or entry price on a planned QQQ entry.");
            _activeSide = plan.Side;
            _stop = plan.Stop;
            _atBreakeven = false;
            Execute(plan.Shares * plan.Side, second, bar.Open, "entry");
        }
        if (_activeSide == 0)
            return;
        if (second > plan.Cutoff)
            throw new InvalidOperationException("LEAN did not receive the scheduled exit bar.");

        var adverse = plan.Side > 0 ? bar.Low : bar.High;
        var favorable = plan.Side > 0 ? bar.High : bar.Low;
        if (second == plan.Cutoff)
            Close(plan, second, bar.Open, "timed");
        else if ((bar.Open - _stop) * plan.Side < 0)
            Close(plan, second, bar.Open, "gap_stop");
        else if ((bar.Open - plan.Target) * plan.Side >= 0)
            Close(plan, second, plan.Target, "target");
        else if ((adverse - _stop) * plan.Side <= 0)
            Close(plan, second, _stop, _atBreakeven ? "breakeven" : "stop");
        else if ((favorable - plan.Target) * plan.Side >= 0)
            Close(plan, second, plan.Target, "target");
        else if (!_atBreakeven && plan.BreakevenTrigger is decimal trigger && (favorable - trigger) * plan.Side >= 0)
        {
            _stop = plan.Price;
            _atBreakeven = true;
        }
    }

    private void Close(ReplayPlan plan, int second, decimal price, string kind)
    {
        Execute(-plan.Shares * _activeSide, second, price, kind);
        _activeSide = 0;
    }

    private void Execute(int quantity, int second, decimal price, string kind)
    {
        // The bracket rules choose the price and ordering for this one-second bar.
        // LEAN creates the order and owns the fill and position updates.
        var tag = FormattableString.Invariant($"{Time:yyyyMMdd}|{second}|{kind}|{price}");
        var ticket = MarketOrder(_symbol, quantity, tag: tag);
        if (ticket.Status != OrderStatus.Filled)
            throw new InvalidOperationException($"LEAN did not fill {kind}: {ticket.Status}.");
    }

    public override void OnOrderEvent(OrderEvent fill)
    {
        if (fill.Status != OrderStatus.Filled)
            return;
        var tag = Transactions.GetOrderById(fill.OrderId).Tag.Split('|');
        _fills.Add(new ReplayFill(tag[0], int.Parse(tag[1], CultureInfo.InvariantCulture),
            tag[2], fill.FillPrice, fill.FillQuantity));
    }

    public override void OnEndOfAlgorithm()
    {
        if (_activeSide != 0 || _fills.Count != 2 * _input.Plans.Count)
            throw new InvalidOperationException("LEAN did not return a matched fill pair for every planned trade.");
        File.WriteAllText(Path.Combine(Environment.GetEnvironmentVariable("PRIMUS_LEAN_INPUT"), "fills.json"), JsonSerializer.Serialize(_fills));
    }

    public sealed record ReplayInput(string Start, string End, int AccountSize, Dictionary<string, ReplayPlan> Plans);
    public sealed record ReplayPlan(int Entry, int Cutoff, int Side, int Shares,
        decimal Price, decimal Stop, decimal Target, decimal? BreakevenTrigger);
    public sealed record ReplayFill(string Date, int Second, string Kind, decimal Price, decimal Quantity);

    private sealed class PrimusFillModel : ImmediateFillModel
    {
        public override OrderEvent MarketFill(Security security, MarketOrder order)
        {
            var fill = new OrderEvent(order, security.LocalTime.ConvertToUtc(security.Exchange.TimeZone), OrderFee.Zero);
            fill.FillPrice = decimal.Parse(order.Tag.Split('|')[3], CultureInfo.InvariantCulture);
            fill.FillQuantity = order.Quantity;
            fill.Status = OrderStatus.Filled;
            return fill;
        }
    }
}

public sealed class PrimusSecond : BaseData
{
    public decimal Open { get; set; }
    public decimal High { get; set; }
    public decimal Low { get; set; }
    public override DateTime EndTime { get => Time.AddSeconds(1); set => Time = value.AddSeconds(-1); }

    public override SubscriptionDataSource GetSource(SubscriptionDataConfig config, DateTime date, bool isLiveMode) =>
        new(Path.Combine(Environment.GetEnvironmentVariable("PRIMUS_LEAN_INPUT"), date.ToString("yyyyMMdd") + ".csv"), SubscriptionTransportMedium.LocalFile);

    public override BaseData Reader(SubscriptionDataConfig config, string line, DateTime date, bool isLiveMode)
    {
        if (string.IsNullOrWhiteSpace(line))
            return null;
        var fields = line.Split(',');
        return new PrimusSecond
        {
            Symbol = config.Symbol,
            Time = date.Date.AddHours(9).AddMinutes(30).AddSeconds(int.Parse(fields[0], CultureInfo.InvariantCulture)),
            Open = decimal.Parse(fields[1], CultureInfo.InvariantCulture),
            High = decimal.Parse(fields[2], CultureInfo.InvariantCulture),
            Low = decimal.Parse(fields[3], CultureInfo.InvariantCulture),
            Value = decimal.Parse(fields[4], CultureInfo.InvariantCulture)
        };
    }
}
