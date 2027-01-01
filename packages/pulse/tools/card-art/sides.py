"""Generate the individual full-resolution T4 and T5 prints offline."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from PIL import Image, ImageChops

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent
from generate import EXPECTED, decoder_sources, digest, replace_once, require

# Half-open bounds. The margin of ten source pixels protects edge filtering.
PRINTS = {
    'rare-t4': ((16, 21, 558, 798), '4cceb128a5608c71c064219eaab92d668e69a85689a5cdbc33c1fe97ff135401'),
    'rare-t5': ((561, 21, 1107, 798), '7720854ec0bb3716ae6d37bae28264dda1814cc1945c8d1579fb981b7b940361'),
}


def verify(source, folder):
    with Image.open(source) as atlas:
        for name, (box, expected) in PRINTS.items():
            path = folder / (name + '.webp')
            require(digest(path.read_bytes()) == expected, 'Unexpected bytes in ' + name)
            with Image.open(path) as sheet:
                require(sheet.size == atlas.size == (1122, 1402), 'Sheet size')
                require(sheet.mode == atlas.mode == 'RGB' and sheet.n_frames == 1, 'Sheet format')
                require(sheet.info['icc_profile'] == atlas.info['icc_profile'], 'ICC profile')
                delta = ImageChops.difference(atlas.crop(box), sheet.crop(box))
                require(delta.getbbox() is None, 'RGB difference on ' + name)
                print(f'{name}: {path.stat().st_size} bytes, identical samples in {box}')


def stage_encoder(image_root, stage):
    # Reuse the existing atlas generator and decoder in this temporary directory.
    # Horizontal splitting needs a coefficient offset for each macroblock.
    decoder_sources(image_root, stage)
    decoder = stage / 'decode.go'
    decoder.write_text(replace_once(decoder.read_text(),
                                    'if mbx==0 { op=append(op,len(d.op[0].history)) }',
                                    'op=append(op,len(d.op[0].history))'))
    shared = (ROOT / 'encode.go').read_text()
    (stage / 'encode.go').write_text(replace_once(shared, 'func main() {', 'func makeAtlas() {'))
    shutil.copyfile(ROOT / 'sides.go', stage / 'sides.go')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path, help='Full foil/rare.webp')
    parser.add_argument('destination', type=Path, help='New directory, or an existing directory for --verify')
    parser.add_argument('--verify', action='store_true', help='Verify the committed prints without Go')
    parser.add_argument('--go', type=Path, default=shutil.which('go'))
    parser.add_argument('--image-root', type=Path,
                        default=Path.home() / 'go/pkg/mod/golang.org/x/image@v0.39.0')
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    require(digest(source.read_bytes()) == EXPECTED['rare'], 'Unexpected source. Review the atlas first.')
    if args.verify:
        verify(source, args.destination)
        return
    require(not args.destination.exists(), 'Use a new directory')
    require(args.go, 'Set --go to a local Go executable')
    with tempfile.TemporaryDirectory(prefix='a9-sides-') as workdir:
        stage = Path(workdir)
        stage_encoder(args.image_root, stage)
        env = dict(os.environ, TMPDIR=workdir, GO111MODULE='off', GOTOOLCHAIN='local',
                   GOPROXY='off', GOENV='off', GOFLAGS='', CGO_ENABLED='0', GOWORK='off',
                   GOCACHE=str(stage / 'cache'), GOTELEMETRY='off', GOMAXPROCS='2')
        subprocess.run([str(args.go.resolve()), 'run', '.', str(source)], check=True, cwd=stage, env=env)
        verify(source, stage)
        args.destination.mkdir()
        for name in PRINTS:
            shutil.copyfile(stage / (name + '.webp'), args.destination / (name + '.webp'))


if __name__ == '__main__':
    main()
