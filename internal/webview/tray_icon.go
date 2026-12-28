package webview

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"math"
	"sync"
)

var (
	trayIconOnce  sync.Once
	trayIconBytes []byte
)

// TrayTemplateIconPNG returns a crisp 32x32 black-and-transparent RGBA PNG
// template icon matching the DSH Sora geometric prompt mark (`›_`).
//
// With mygo.TrayOptions{IconIsTemplate: true}, macOS automatically tints the
// alpha mask to match the menu bar appearance, and Windows renders it cleanly
// in light or dark taskbar modes.
func TrayTemplateIconPNG() []byte {
	trayIconOnce.Do(func() {
		trayIconBytes = buildTrayTemplateIconPNG(32)
	})
	out := make([]byte, len(trayIconBytes))
	copy(out, trayIconBytes)
	return out
}

func buildTrayTemplateIconPNG(size int) []byte {
	if size < 16 {
		size = 16
	}
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	scale := float64(size) / 32.0

	// Helper to compute rounded-rectangle signed distance (negative = inside).
	roundedRectSDF := func(px, py, cx, cy, hw, hh, r float64) float64 {
		qx := math.Abs(px-cx) - (hw - r)
		qy := math.Abs(py-cy) - (hh - r)
		outside := math.Hypot(math.Max(qx, 0), math.Max(qy, 0))
		inside := math.Min(math.Max(qx, qy), 0)
		return outside + inside - r
	}

	// Distance from point (px, py) to segment (ax, ay)-(bx, by).
	segDist := func(px, py, ax, ay, bx, by float64) float64 {
		vx, vy := bx-ax, by-ay
		wx, wy := px-ax, py-ay
		c1 := wx*vx + wy*vy
		if c1 <= 0 {
			return math.Hypot(px-ax, py-ay)
		}
		c2 := vx*vx + vy*vy
		if c2 <= c1 {
			return math.Hypot(px-bx, py-by)
		}
		t := c1 / c2
		return math.Hypot(px-(ax+t*vx), py-(ay+t*vy))
	}

	// Supersample 4x4 per pixel for razor-sharp anti-aliased edges on Retina & 100% DPI.
	const ss = 4
	const invSS = 1.0 / float64(ss)
	const invTotal = 1.0 / float64(ss*ss)

	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			var coverage float64
			for sy := 0; sy < ss; sy++ {
				for sx := 0; sx < ss; sx++ {
					px := (float64(x) + (float64(sx)+0.5)*invSS) / scale
					py := (float64(y) + (float64(sy)+0.5)*invSS) / scale

					// Outer rounded square frame: [2..30] with 2.4px stroke.
					outer := roundedRectSDF(px, py, 16, 16, 13.5, 13.5, 6.2)
					inner := roundedRectSDF(px, py, 16, 16, 11.0, 11.0, 4.2)
					inFrame := outer <= 0 && inner >= 0

					// Prompt chevron `›`: (9.2, 11.0) -> (14.4, 16.0) -> (9.2, 21.0), stroke radius 1.45.
					d1 := segDist(px, py, 9.2, 11.0, 14.4, 16.0)
					d2 := segDist(px, py, 14.4, 16.0, 9.2, 21.0)
					inChevron := math.Min(d1, d2) <= 1.5

					// Underscore cursor `_`: rounded bar centered at (20.2, 19.6), width 6.6, height 2.8.
					inCursor := roundedRectSDF(px, py, 20.2, 19.6, 3.3, 1.4, 1.1) <= 0

					if inFrame || inChevron || inCursor {
						coverage += invTotal
					}
				}
			}
			if coverage > 0 {
				alpha := uint8(math.Round(coverage * 255.0))
				img.SetNRGBA(x, y, color.NRGBA{R: 0, G: 0, B: 0, A: alpha})
			}
		}
	}

	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}
