import unittest

from .provider import DemoEventProvider
from .replay import ReplayEngine


class ReplayTests(unittest.TestCase):
    def setUp(self):
        self.engine = ReplayEngine(DemoEventProvider())
        self.engine.begin()

    def advance(self, observations: int):
        for _ in range(observations):
            self.engine.step()
        return self.engine.snapshot()

    def test_restart_restores_the_same_session(self):
        first = self.advance(10)
        self.assertEqual(first.replay.status, "COMPLETE")
        self.assertEqual(first.account.realizedPnl, 160)
        self.assertEqual(len(first.events), 10)
        self.engine.begin()
        self.assertEqual(first, self.advance(10))

    def test_pause_cancels_signal_waiting_for_fill(self):
        self.assertEqual(self.advance(4).events[-1].kind, "SIGNAL")
        self.engine.pause()
        self.engine.start()
        after_next_mark = self.advance(1)
        self.assertIsNone(after_next_mark.account.position)
        self.assertEqual(after_next_mark.events[-1].kind, "SYSTEM")

    def test_pause_blocks_the_later_signal_and_preserves_the_planned_exit(self):
        self.advance(5)
        self.engine.pause()
        paused = self.advance(3)
        self.assertEqual(paused.events[-1].reason,
                         "Signal ignored: Bot is paused for new entries (existing position remains open).")
        self.assertEqual(paused.account.unrealizedPnl, 120)
        self.assertEqual(paused.account.realizedPnl, 0)
        exited = self.advance(1)
        self.assertIsNone(exited.account.position)
        self.assertEqual(exited.account.realizedPnl, 160)

    def test_manual_flatten_realizes_pnl_once_and_cannot_reopen_while_paused(self):
        self.advance(6)
        self.engine.flatten()
        flat = self.engine.snapshot()
        self.engine.flatten()
        self.assertEqual(self.engine.snapshot(), flat)
        self.assertEqual(flat.bot.status, "PAUSED")
        self.assertIsNone(flat.account.position)
        self.assertEqual(flat.account.balance, 50_060)
        final = self.advance(4)
        self.assertEqual(final.account.realizedPnl, 60)
        self.assertEqual(sum(event.title == "Simulated exit" for event in final.events), 1)
