"""Reproduce or verify the A9 crystal card sheets, offline. See README.md."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
ORIGINAL = '41e9d2621e1255e52fce284254e316c60e812dc7a94c7e1162b68b0c5c3d8b2b'
GO_SOURCE = '5c9a9b098a8611ba87d30a30d9667b212c789c75bc1dc74507d8c292191d51c4'
UNITS = 'decode filter idct partition pred predfunc quant reconstruct token'.split()
# Inclusive range of rows with bit-for-bit identical decoded samples at full width.
ROWS = {'deal': (799, 1391), 'rare': (0, 798)}
EXPECTED = {
    'deal': 'a0c353815ade68a41ee50e33380f215d8a3e2d4e97c904c89bdff7d82263b383',
    'rare': 'a8ea35d4831a4f3fc7dff8e90421e65d721d3ad7daa7d65643ed0b338f2051d6',
}


def require(condition, issue):
    if not condition:
        raise ValueError(issue)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def replace_once(text, before, after):
    require(text.count(before) == 1, 'Decoder source changed')
    return text.replace(before, after)


def decoder_sources(image_root, out):
    """Instrument a disposable copy of x/image. The installed package stays read-only."""
    sources = {name: (image_root / 'vp8' / (name + '.go')).read_bytes() for name in UNITS}
    require(digest(b''.join(sources.values())) == GO_SOURCE, 'Expected x/image v0.39.0')
    shutil.copyfile(image_root / 'LICENSE', out / 'LICENSE')
    for name, data in sources.items():
        source = replace_once(data.decode(), 'package vp8' +
                              (' // import "golang.org/x/image/vp8"' if name == 'decode' else ''),
                              'package main')
        if name == 'partition':
            # Retain the decoder's probability model. During replay use the
            # modified decisions instead, so all altered contexts are coded correctly.
            source = replace_once(source, 'type partition struct {', '''type partition struct {
                history, stream []bool
                pos int
                out writer''')
            source = replace_once(source, 'func (p *partition) readBit(prob uint8) bool {',
                                  '''func (p *partition) readBit(prob uint8) bool {
                if p.stream!=nil {
                    bit:=p.stream[p.pos]
                    p.pos++
                    p.out.add(prob,bit)
                    return bit
                }
                bit:=p.sourceBit(prob)
                p.history=append(p.history,bit)
                return bit
            }
            func (p *partition) sourceBit(prob uint8) bool {''')
        if name == 'decode':
            # Record only frame ranges and pre-filtered edge samples.
            for anchor, hook in [
                ('for i := range d.segmentHeader.prob {', 'segAt=len(d.fp.history)'),
                ('skip := d.reconstruct(mbx, mby)', '''
                    if mbx==0 { op=append(op,len(d.op[0].history)) }
                    slices=append(slices,len(d.fp.history))'''),
                ('if d.filterHeader.level != 0 {', '''
                    raw[0]=append([]byte{},d.img.Y...)
                    raw[1]=append([]byte{},d.img.Cb...)
                    raw[2]=append([]byte{},d.img.Cr...)'''),
            ]:
                source = replace_once(source, anchor, 'if d.fp.stream==nil {' + hook + '}\n' + anchor)
        (out / (name + '.go')).write_text(source)


def verify(source, folder):
    from PIL import Image, ImageChops
    with Image.open(source) as atlas:
        for name, (first, last) in ROWS.items():
            asset = folder / (name + '.webp')
            require(digest(asset.read_bytes()) == EXPECTED[name], str(asset))
            with Image.open(asset) as sheet:
                require(sheet.size == atlas.size == (1122, 1402), 'Sheet size')
                require(sheet.mode == atlas.mode == 'RGB' and sheet.n_frames == 1, 'Sheet format')
                require(sheet.info['icc_profile'] == atlas.info['icc_profile'], 'ICC profile')
                box = (0, first, atlas.width, last + 1)
                delta = ImageChops.difference(atlas.crop(box), sheet.crop(box))
                require(delta.getbbox() is None, 'RGB difference on ' + name)
                print(f'{name}: {asset.stat().st_size} bytes, identical rows {first}..{last}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path, help='Original foil/crystal.webp')
    parser.add_argument('destination', type=Path, help='New output directory, or existing for --verify')
    parser.add_argument('--verify', action='store_true', help='Check existing files, without Go')
    parser.add_argument('--go', type=Path, default=shutil.which('go'))
    parser.add_argument('--image-root', type=Path,
                        default=Path.home() / 'go/pkg/mod/golang.org/x/image@v0.39.0')
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    require(digest(source.read_bytes()) == ORIGINAL, 'Unexpected atlas. Review it before regenerating.')
    if args.verify:
        verify(source, args.destination)
        return
    require(not args.destination.exists(), 'Use a new output directory')
    require(args.go, 'Set --go to an installed Go executable')
    with tempfile.TemporaryDirectory(prefix='a9-crystal-') as workdir:
        stage = Path(workdir)
        decoder_sources(args.image_root, stage)
        shutil.copyfile(ROOT / 'encode.go', stage / 'encode.go')
        env = dict(os.environ, TMPDIR=workdir, GO111MODULE='off', GOTOOLCHAIN='local',
                   GOPROXY='off', GOENV='off', GOFLAGS='', CGO_ENABLED='0', GOWORK='off',
                   GOCACHE=str(stage / 'cache'), GOTELEMETRY='off')
        subprocess.run([str(args.go.resolve()), 'run', '.', str(source)],
                       check=True, cwd=stage, env=env)
        verify(source, stage)
        args.destination.mkdir()
        for name in ROWS:
            shutil.copyfile(stage / (name + '.webp'), args.destination / (name + '.webp'))


if __name__ == '__main__':
    main()
