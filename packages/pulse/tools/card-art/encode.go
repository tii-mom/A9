// Offline encoder for one known source. generate.py pins its SHA-256,
// stages x/image in an isolated directory and verifies every emitted sheet.
package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"math/bits"
	"os"
)

var raw [3][]byte
var op, slices []int
var segAt int

func open(data []byte) *Decoder {
	d := NewDecoder()
	d.Init(bytes.NewReader(data), len(data))
	if _, err := d.DecodeFrameHeader(); err != nil {
		panic(err)
	}
	return d
}

// Boolean range encoder for VP8. Each decision uses the probability selected
// by x/image in its current neighbour context. Retained coefficients stay intact.
type writer struct {
	lo, r int
	bits  []byte
}

func (w *writer) add(prob uint8, v bool) {
	if w.r == 0 {
		w.r = 255
	}
	split := 1 + ((w.r - 1) * int(prob) >> 8)
	if v {
		w.r -= split
		w.lo += split
	} else {
		w.r = split
	}
	if w.lo >= 256 {
		w.lo -= 256
		j := len(w.bits) - 1
		for w.bits[j] == 1 {
			w.bits[j] = 0
			j--
		}
		w.bits[j] = 1
	}
	for w.r < 128 {
		w.r *= 2
		w.bits = append(w.bits, byte(w.lo>>7))
		w.lo = (w.lo * 2) & 255
	}
}

func (w *writer) finish() []byte {
	for i := 7; i >= 0; i-- {
		w.bits = append(w.bits, byte((w.lo>>i)&1))
	}
	out := make([]byte, (len(w.bits)+7)/8+3)
	for i, b := range w.bits {
		out[i>>3] |= b << (7 - i%8)
	}
	return out
}

// Replay header and residual decisions through the entropy model on the
// pinned source. Keep the ICC, dimensions and VP8 frame header. This file
// has a single VP8 chunk beginning at byte 502 after its RIFF metadata.
func packFile(a []byte, header, coeff []bool) []byte {
	d := open(a[502:])
	d.fp.stream = header
	d.op[0].stream = coeff
	if _, err := d.DecodeFrame(); err != nil {
		panic(err)
	}
	if d.fp.pos != len(header) || d.op[0].pos != len(coeff) {
		panic("bad entropy")
	}
	h, b := d.fp.out.finish(), d.op[0].out.finish()
	p := append([]byte{}, a[:512]...)
	p = append(p, h...)
	p = append(p, b...)
	size := len(p) - 502
	if size%2 != 0 {
		p = append(p, 0)
	}
	binary.LittleEndian.PutUint32(p[4:], uint32(len(p)-8))
	binary.LittleEndian.PutUint32(p[498:], uint32(size))
	x := (len(h) << 5) | int(a[502]&31)
	p[502] = byte(x)
	p[503] = byte(x >> 8)
	p[504] = byte(x >> 16)
	return p
}

type col struct {
	val   [4]int
	score int
}

func absInt(x int) int {
	if x < 0 {
		return -x
	}
	return x
}

func cost(x int) int {
	if x == 0 {
		return 0
	}
	return 3 + bits.Len(uint(absInt(x)))
}

// Enumerate sparse coefficient columns for one reconstructed bottom-row
// value after the vertical inverse transform. Only the new boundary row
// needs this search. Quantizers are fixed by segment 3 of this specific atlas.
func columns(dc, ac int) map[int]col {
	out := map[int]col{}
	for b := -6; b <= 6; b++ {
		for c := -2; c <= 2; c++ {
			for d := -6; d <= 6; d++ {
				s := cost(b) + cost(c) + cost(d)
				if d != 0 {
					s += 8
				} else if c != 0 {
					s += 4
				} else if b != 0 {
					s += 2
				}
				z := c*ac - ((b * ac * 85627) >> 16) - ((d * ac * 35468) >> 16)
				for a := -250; a <= 250; a++ {
					v := a*dc + z
					score := s + cost(a) + 1
					if old := out[v]; old.score == 0 || score < old.score {
						out[v] = col{[4]int{a, b, c, d}, score}
					}
				}
			}
		}
	}
	return out
}

// Solve the horizontal inverse transform for the exact four requested
// samples. The intervals account for VP8 rounding. Lower cost breaks ties
// only between exact matches, never between different output colours.
func solve(target []byte, dc, ac map[int]col) [16]int {
	f, g, h, i := int(target[0])-128, int(target[1])-128, int(target[2])-128, int(target[3])-128
	d, c := 4*(f-i), 4*(g-h)
	u, v := (d*85627+c*35468)>>17, (d*35468-c*85627)>>17
	best := 100000
	var out [16]int
	for j := u - 5; j <= u+5; j++ {
		if ac[j].score == 0 {
			continue
		}
		for k := v - 5; k <= v+5; k++ {
			if ac[k].score == 0 {
				continue
			}
			xx := (j * 85627 >> 16) + (k * 35468 >> 16)
			yy := (j * 35468 >> 16) - (k * 85627 >> 16)
			for a := max(8*f-xx, 8*i+xx) - 4; a <= min(8*f-xx, 8*i+xx)+3; a++ {
				for b := max(8*g-yy, 8*h+yy) - 4; b <= min(8*g-yy, 8*h+yy)+3; b++ {
					if (a+b)%2 != 0 {
						continue
					}
					x, y := dc[(a+b)/2], ac[(a-b)/2]
					if x.score == 0 || y.score == 0 {
						continue
					}
					score := x.score + y.score + ac[j].score + ac[k].score
					if score < best {
						best = score
						for t := 0; t < 4; t++ {
							out[t*4] = x.val[t]
							out[t*4+1] = ac[j].val[t]
							out[t*4+2] = y.val[t]
							out[t*4+3] = ac[k].val[t]
						}
					}
				}
			}
		}
	}
	if best == 100000 {
		panic(fmt.Sprint("no solution: ", target[:4]))
	}
	return out
}

type decisions []bool

func (b *decisions) put(x, n int) {
	for i := n - 1; i >= 0; i-- {
		*b = append(*b, (x>>i)&1 != 0)
	}
}

// Emit a 4x4 coefficient block in VP8 zig-zag token order.
func (b *decisions) residual(data [16]int) {
	end := 16
	for end > 0 && data[zigzag[end-1]] == 0 {
		end--
	}
	if end == 0 {
		b.put(0, 1)
		return
	}
	prev := true
	for q := 0; q < end; q++ {
		if prev {
			b.put(1, 1)
		}
		v := data[zigzag[q]]
		prev = v != 0
		if !prev {
			b.put(0, 1)
			continue
		}
		b.put(1, 1)
		a := absInt(v)
		switch {
		case a == 1:
			b.put(0, 1)
		case a == 2:
			b.put(4, 3)
		case a <= 4:
			b.put(5, 3)
			b.put(a-3, 1)
		case a <= 6:
			b.put(12, 4)
			b.put(a-5, 1)
		case a <= 10:
			b.put(13, 4)
			b.put(a-7, 2)
		default:
			cat := 0
			for cat < 3 && a >= 3+(16<<cat) {
				cat++
			}
			b.put(7, 3)
			b.put(cat, 2)
			n := 3 + cat
			if cat == 3 {
				n = 11
			}
			b.put(a-3-(8<<cat), n)
		}
		if v < 0 {
			b.put(1, 1)
		} else {
			b.put(0, 1)
		}
	}
	if end < 16 {
		b.put(0, 1)
	}
}

func main() {
	if len(os.Args) != 2 {
		panic("invoke generate.py")
	}
	// Keep through Y=799 on the upper print and through Y=1391 on
	// the lower print. This includes both full windows and the outer
	// samples required by anti-aliased corners. VP8 uses 16-row blocks.
	const cut, end = 50, 87
	a, err := os.ReadFile(os.Args[1])
	if err != nil {
		panic(err)
	}
	if len(a) != 360192 {
		panic("unexpected source size")
	}
	d := open(a[502:])
	if _, err := d.DecodeFrame(); err != nil {
		panic(err)
	}
	if !d.segmentHeader.updateMap || d.useSkipProb || d.nOP != 1 || d.mbw != 71 || d.mbh != 88 {
		panic("source")
	}
	H, C := d.fp.history, d.op[0].history
	slices = append(slices, len(H))
	op = append(op, len(C))
	const width = 71
	// Skipped macroblocks use DC prediction. Recompute segment frequencies
	// for the retained region and inject a skip decision for every macroblock.
	blank := func(h *decisions, n int) {
		for i := 0; i < n; i++ {
			h.put(3, 2)
			h.put(1, 1)
			h.put(8, 4)
		}
	}
	original := func(h, c *decisions, lo, hi int) {
		for i := lo * width; i < hi*width; i++ {
			a, b := slices[i], slices[i+1]
			*h = append(*h, H[a:a+2]...)
			h.put(0, 1)
			*h = append(*h, H[a+2:b]...)
		}
		*c = append(*c, C[op[lo]:op[hi]]...)
	}
	header := func(lo, hi, forced int) decisions {
		var counts [4]int
		for j := lo * width; j < hi*width; j++ {
			seg := int(btou(H[slices[j]]))*2 + int(btou(H[slices[j]+1]))
			counts[seg]++
		}
		counts[3] += (d.mbh - (hi - lo)) * width
		h := append(decisions{}, H[:segAt]...)
		prob := func(a, b int) int { return (a*256 + (a+b)/2) / (a + b) }
		for _, x := range []int{prob(counts[0]+counts[1], counts[2]+counts[3]), prob(counts[0], counts[1]), prob(counts[2], counts[3])} {
			h.put(1, 1)
			h.put(x, 8)
		}
		h = append(h, H[segAt+27:slices[0]-1]...)
		h.put(1, 1)
		h.put(((hi-lo)*width+forced)*256/(d.mbh*width), 8)
		return h
	}
	topH, topC := header(0, cut, 0), decisions{}
	original(&topH, &topC, 0, cut)
	blank(&topH, (d.mbh-cut)*width)
	upper := packFile(a, topH, topC)
	if err := os.WriteFile("rare.webp", upper, 0644); err != nil {
		panic(err)
	}

	yuv := []map[int]col{columns(7, 7), columns(5, 6), columns(6, 6)}
	const start = cut
	botH, botC := header(start, end, width+1), decisions{}
	// Fill the unused upper region with neutral black (Y=16, U=V=128).
	// Only one macroblock needs a nonzero Walsh DC coefficient.
	botH.put(3, 2)
	botH.put(0, 1)
	botH.put(8, 4)
	botC.residual([16]int{-512})
	botC.put(0, 24)
	blank(&botH, (start-1)*width-1)
	// Rebuild the row above the first preserved macroblocks. Filtered
	// vertical prediction at the left image boundary includes a 129 sample.
	edge := [4]int{16, 16, 16, 16}
	for r := 0; r < 4; r++ {
		adj := [6]int{129, edge[0], edge[1], edge[2], edge[3], 16}
		for x := 0; x < 4; x++ {
			edge[x] = (adj[x] + 2*adj[x+1] + adj[x+2] + 2) >> 2
		}
	}
	for j := 0; j < d.mbw; j++ {
		// Segment 3, residuals present, vertical Y4 and vertical UV8.
		botH.put(3, 2)
		botH.put(0, 2)
		for i := 0; i < 16; i++ {
			botH.put(6, 3)
		}
		botH.put(2, 2)
		for p := 0; p < 3; p++ {
			size := 16
			dc, ac := yuv[0], yuv[0]
			if p != 0 {
				size = 8
				dc = yuv[1]
				ac = yuv[2]
			}
			botC.put(0, (size/4-1)*size/4)
			for x := 0; x < size; x += 4 {
				at := (start*size-1)*(size*d.mbw) + j*size + x
				lane := [4]byte{}
				copy(lane[:], raw[p][at:])
				if p == 0 {
					for i := 0; i < 4; i++ {
						color := 16
						if j == 0 && x == 0 {
							color = edge[i]
						}
						lane[i] = byte(int(lane[i]) + 128 - color)
					}
				}
				coeff := solve(lane[:], dc, ac)
				botC.residual(coeff)
			}
		}
	}
	original(&botH, &botC, start, end)
	blank(&botH, (d.mbh-end)*width)
	lower := packFile(a, botH, botC)
	if err := os.WriteFile("deal.webp", lower, 0644); err != nil {
		panic(err)
	}

}
