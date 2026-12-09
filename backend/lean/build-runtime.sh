#!/bin/sh
set -eu

repo=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
runtime=${QT_LEAN_RUNTIME:-"$repo/data/lean-runtime"}
revision=58c3d0e53eae4e39b51afab36c58bba6a5fdd680
sdk="$runtime/dotnet/dotnet"
if [ ! -x "$sdk" ]; then
    printf '%s\n' "Extract the .NET 10 SDK for this machine into $runtime/dotnet first." >&2
    exit 1
fi

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
curl --fail --location --retry 2 "https://codeload.github.com/QuantConnect/Lean/tar.gz/$revision" -o "$scratch/source.tgz"
mkdir "$scratch/source"
tar -xzf "$scratch/source.tgz" -C "$scratch/source" --strip-components=1
cp "$repo/backend/lean/PrimusReplay.cs" "$scratch/source/Algorithm.CSharp/"
export DOTNET_CLI_HOME="$runtime/cli"
export DOTNET_CLI_TELEMETRY_OPTOUT=1
export DOTNET_GENERATE_ASPNET_CERTIFICATE=false
export MSBuildEnableWorkloadResolver=false
"$sdk" build "$scratch/source/Launcher/QuantConnect.Lean.Launcher.csproj" -m:1 /nr:false -c Release -p:RunAnalyzers=false -p:UseSharedCompilation=false

mkdir -p "$runtime/launcher" "$runtime/market-data"
cp -R "$scratch/source/Launcher/bin/Release/." "$runtime/launcher/"
cp -R "$scratch/source/Data/market-hours" "$scratch/source/Data/symbol-properties" "$runtime/market-data/"
printf '%s\n' "$revision" > "$runtime/version"
shasum -a 256 "$repo/backend/lean/PrimusReplay.cs" | cut -d ' ' -f 1 > "$runtime/adapter-sha256"
