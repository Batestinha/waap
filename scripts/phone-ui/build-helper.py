#!/usr/bin/env python3
"""Build the small ADB snapshot helper using an existing Android SDK; no downloads."""
import argparse
from pathlib import Path
import subprocess
import tempfile

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--android-jar', type=Path, required=True)
parser.add_argument('--d8', type=Path, required=True)
parser.add_argument('--output', type=Path, required=True)
args=parser.parse_args()
if args.output.exists(): parser.error('Output already exists; choose a new explicit artifact path.')
with tempfile.TemporaryDirectory(prefix='wabp-phone-ui-build-') as scratch:
    source=Path(__file__).with_name('UiSnapshot.java')
    subprocess.run(['javac','--release','8','-classpath',str(args.android_jar),'-d',scratch,str(source)],check=True,timeout=45)
    classes=[str(p) for p in Path(scratch).rglob('*.class')]
    subprocess.run([str(args.d8),'--lib',str(args.android_jar),'--output',str(args.output),*classes],check=True,timeout=45)
args.output.chmod(0o600)
print(args.output)
