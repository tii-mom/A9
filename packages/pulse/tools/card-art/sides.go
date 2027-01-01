// Full-size horizontal splits for the pinned rare.webp. Only the unused side
// changes. Both new WebPs use the same ICC profile and source coordinates.
package main

import (
	"os"
)

type lane [4]int

// First inverse transform pass, preserving VP8's integer rounding.
func inverseColumn(col lane, dc, ac int) lane {
	a := col[0]*dc + col[2]*ac
	b := col[0]*dc - col[2]*ac
	c := (col[1] * ac * 35468 >> 16) - (col[3] * ac * 85627 >> 16)
	d := (col[1] * ac * 85627 >> 16) + (col[3] * ac * 35468 >> 16)
	return lane{a + d, b + c, b - c, a - d}
}

func nearest(x, d int) int {
	if x < 0 {
		return -((-x + d/2) / d)
	}
	return (x + d/2) / d
}

// Use only the first two coefficient columns of each boundary block.
// Test exact pre-filter samples, with bit cost as a tiebreaker. This
// atlas needs small AC corrections to reproduce all four edge samples.
func rightEdge(t lane, dc, ac int) [16]int {
	best := int(^uint(0) >> 1)
	var out [16]int
	for _, radius := range []int{1, 2, 3} {
		for i := -radius; i <= radius; i++ {
			for j := -radius; j <= radius; j++ {
				for k := -radius; k <= radius; k++ {
					for m := -radius; m <= radius; m++ {
						col := lane{i, j, k, m}
						score := cost(i) + cost(j) + cost(k) + cost(m)
						if score >= best {
							continue
						}
						p := inverseColumn(col, ac, ac)
						var z lane
						for l := range z {
							z[l] = 8*t[l] + (p[l] * 85627 >> 16)
						}
						remainder, price, found := firstColumn(z, dc, ac)
						if found && score+price < best {
							best = score + price
							for r := range col {
								out[r*4] = remainder[r]
								out[r*4+1] = col[r]
							}
						}
					}
				}
			}
		}
		if best < int(^uint(0)>>1) {
			return out
		}
	}
	panic("unable to reproduce VP8 edge exactly")
}

// The second inverse pass rounds by adding four then shifting three bits.
// Intersect the allowed intervals for rows 0/3 and 1/2 respectively.
func firstColumn(z lane, dc, ac int) (lane, int, bool) {
	q0 := nearest(z[0]+z[1]+z[2]+z[3], 4*dc)
	q2 := nearest(z[0]-z[1]-z[2]+z[3], 4*ac)
	q1 := nearest((z[0]-z[3])*85627+(z[1]-z[2])*35468, 262144*ac)
	q3 := nearest((z[0]-z[3])*35468-(z[1]-z[2])*85627, 262144*ac)
	var result lane
	best := 0
	found := false
	for u := q1 - 1; u <= q1+1; u++ {
		for v := q3 - 1; v <= q3+1; v++ {
			c := (u * ac * 35468 >> 16) - (v * ac * 85627 >> 16)
			d := (u * ac * 85627 >> 16) + (v * ac * 35468 >> 16)
			minA, maxA := max(z[0]-d, z[3]+d)-4, min(z[0]-d, z[3]+d)+3
			minB, maxB := max(z[1]-c, z[2]+c)-4, min(z[1]-c, z[2]+c)+3
			if minA > maxA || minB > maxB {
				continue
			}
			for l := q0 - 1; l <= q0+1; l++ {
				for n := q2 - 1; n <= q2+1; n++ {
					a, b := l*dc+n*ac, l*dc-n*ac
					if a < minA || a > maxA || b < minB || b > maxB {
						continue
					}
					s := cost(l) + cost(u) + cost(n) + cost(v)
					if !found || s < best {
						found = true
						best = s
						result = lane{l, u, n, v}
					}
				}
			}
		}
	}
	return result, best, found
}

// T5 predicts from the last column immediately before it. Recreate that
// column from the left, using segment 3 and horizontal Y4/UV8 predictors.
func bridge(h, c *decisions, at, y, width int) {
	h.put(3, 2)
	h.put(0, 2)
	for i := 0; i < 16; i++ {
		h.put(28, 5)
	}
	h.put(6, 3)
	edge := lane{16, 16, 16, 16}
	if y == 0 {
		// The unavailable row above the first macroblock is fixed at 127.
		for i := 0; i < 4; i++ {
			a, b, g, d := edge[0], edge[1], edge[2], edge[3]
			edge = lane{(127 + 2*a + b + 2) / 4, (a + 2*b + g + 2) / 4, (b + 2*g + d + 2) / 4, (g + 3*d + 2) / 4}
		}
	}
	for p := 0; p < 3; p++ {
		size, dc, ac := 16, 7, 7
		if p != 0 {
			size, dc, ac = 8, 5, 6
		}
		for r := 0; r < size; r += 4 {
			c.put(0, size/4-1)
			var t lane
			for j := range t {
				color := 128
				if p == 0 {
					color = 16
					if r == 0 {
						color = edge[j]
					}
				}
				t[j] = int(raw[p][(y*size+r+j)*size*width+at*size-1]) - color
			}
			c.residual(rightEdge(t, dc, ac))
		}
	}
}

func makeSplit(a []byte, d *Decoder, left, right int) []byte {
	H, C := d.fp.history, d.op[0].history
	width := d.mbw
	var counts [4]int
	var body, coeff decisions
	active := 0
	for y := 0; y < d.mbh; y++ {
		for x := 0; x < width; x++ {
			index := y*width + x
			off := slices[index]
			if y < 50 && x >= left && x < right {
				// Keep all quantized coefficients and predictor choices of this block.
				counts[int(btou(H[off]))*2+int(btou(H[off+1]))]++
				body = append(body, H[off:slices[index+1]]...)
				coeff = append(coeff, C[op[index]:op[index+1]]...)
				if !H[off+2] {
					active++
				}
			} else {
				counts[3]++
				if x == 0 && y == 0 {
					// One Walsh DC coefficient fills the unused left half with neutral black.
					body.put(3, 2)
					body.put(0, 1)
					body.put(8, 4)
					coeff.residual([16]int{-512})
					coeff.put(0, 24)
					active++
				} else if left > 0 && x == left-1 && y < 50 {
					bridge(&body, &coeff, left, y, width)
					active++
				} else {
					body.put(3, 2)
					body.put(1, 1)
					body.put(8, 4)
				}
			}
		}
	}
	// Refresh the segment and residual-skip probabilities for this split.
	header := append(decisions{}, H[:segAt]...)
	prob := func(a, b int) int { return (a*256 + (a+b)/2) / (a + b) }
	for _, v := range []int{prob(counts[0]+counts[1], counts[2]+counts[3]), prob(counts[0], counts[1]), prob(counts[2], counts[3])} {
		header.put(1, 1)
		header.put(v, 8)
	}
	header = append(header, H[segAt+27:slices[0]-9]...)
	header.put(1, 1)
	header.put(active*256/(width*d.mbh), 8)
	return packFile(a, append(header, body...), coeff)
}

func main() {
	if len(os.Args) != 2 {
		panic("invoke sides.py")
	}
	a, err := os.ReadFile(os.Args[1])
	if err != nil {
		panic(err)
	}
	if len(a) != 221714 {
		panic("unexpected source size")
	}
	d := open(a[502:])
	if _, err := d.DecodeFrame(); err != nil {
		panic(err)
	}
	if !d.segmentHeader.updateMap || !d.useSkipProb || d.nOP != 1 || d.mbw != 71 || d.mbh != 88 {
		panic("unexpected source layout")
	}
	slices = append(slices, len(d.fp.history))
	op = append(op, len(d.op[0].history))
	// The gap between the original prints straddles macroblock boundary x=560.
	if err := os.WriteFile("rare-t4.webp", makeSplit(a, d, 0, 35), 0644); err != nil {
		panic(err)
	}
	if err := os.WriteFile("rare-t5.webp", makeSplit(a, d, 35, 71), 0644); err != nil {
		panic(err)
	}
}
