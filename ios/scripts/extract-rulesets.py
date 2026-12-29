#!/usr/bin/env python3
"""Extract the bundled .srs rule-sets from the Android client's
BundledRuleSets.kt (base64 text, because the repo snapshot push only
carries UTF-8) into ios/PacketTunnel/rulesets/ for the extension bundle.
Single source of truth stays the Kotlin file; run by CI and by
prepare-assets.sh locally.
"""
import base64
import pathlib
import re
import sys

repo = pathlib.Path(__file__).resolve().parents[2]
source = repo / "android/app/src/main/java/io/github/akaagiao1/confgen/BundledRuleSets.kt"
out_dir = repo / "ios/PacketTunnel/rulesets"
out_dir.mkdir(parents=True, exist_ok=True)

text = source.read_text()
entries = re.findall(r'"([\w-]+)" to \(\s*(.*?)\s*\)\s*[,)]', text, re.S)
if not entries:
    sys.exit(f"no rule-set entries found in {source}")
for tag, body in entries:
    chunks = re.findall(r'"([A-Za-z0-9+/=]+)"', body)
    data = base64.b64decode("".join(chunks))
    if not data.startswith(b"SRS"):
        sys.exit(f"{tag}: decoded data is not an SRS file")
    (out_dir / f"{tag}.srs").write_bytes(data)
    print(f"{tag}.srs {len(data)} bytes")
