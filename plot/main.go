// Command pi-logf-plot renders stacked log metric panels from stdin JSON to stdout PNG.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image/color"
	"io"
	"math"
	"os"
	"time"

	"gonum.org/v1/plot"
	"gonum.org/v1/plot/plotter"
	"gonum.org/v1/plot/vg"
	"gonum.org/v1/plot/vg/draw"
	"gonum.org/v1/plot/vg/vgimg"
)

const panelHeight = 96

// Colors are non-premultiplied. color.RGBA needs each channel <= alpha.
var (
	bandColor = color.NRGBA{R: 59, G: 130, B: 246, A: 70}
	edgeColor = color.NRGBA{R: 59, G: 130, B: 246, A: 170}
	meanColor = color.NRGBA{R: 37, G: 99, B: 235, A: 255}
	p50Color  = color.NRGBA{R: 5, G: 150, B: 105, A: 255}
	p99Color  = color.NRGBA{R: 220, G: 38, B: 38, A: 255}
	markColor = color.NRGBA{R: 220, G: 38, B: 38, A: 255}
)

// Payload is the renderer input. The caller makes MaxX > MinX.
type Payload struct {
	Width  int     `json:"width"`
	Time   bool    `json:"time"`
	MinX   float64 `json:"min_x"`
	MaxX   float64 `json:"max_x"`
	Panels []Panel `json:"panels"`
}

// Panel holds one envelope series. Each Env item is [x, min, max, mean].
type Panel struct {
	Title string       `json:"title"`
	Log   bool         `json:"log"`
	Env   [][4]float64 `json:"env"`
	P50   *float64     `json:"p50"`
	P99   *float64     `json:"p99"`
	Marks []float64    `json:"marks"`
}

func main() {
	var payload Payload
	raw, err := io.ReadAll(os.Stdin)
	if err == nil {
		err = json.Unmarshal(raw, &payload)
	}
	var png []byte
	if err == nil {
		png, err = renderPNG(payload)
	}
	if err == nil {
		_, err = os.Stdout.Write(png)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// renderPNG renders all panels stacked vertically into one PNG image.
func renderPNG(payload Payload) ([]byte, error) {
	if len(payload.Panels) == 0 {
		return nil, fmt.Errorf("no panels to render")
	}
	img := vgimg.NewWith(
		vgimg.UseWH(vg.Points(float64(payload.Width)), vg.Points(float64(panelHeight*len(payload.Panels)))),
		vgimg.UseDPI(144), // 2x pixels over the point layout (Retina-crisp at 512pt wide)
		vgimg.UseBackgroundColor(color.White),
	)
	dc := draw.New(img)
	tiles := draw.Tiles{Rows: len(payload.Panels), Cols: 1, PadX: vg.Points(2), PadY: vg.Points(2)}
	for i, panel := range payload.Panels {
		p, err := buildPanelPlot(panel, payload, i == len(payload.Panels)-1)
		if err != nil {
			return nil, fmt.Errorf("panel %q: %w", panel.Title, err)
		}
		p.Draw(tiles.At(dc, 0, i))
	}
	var out bytes.Buffer
	if _, err := (vgimg.PngCanvas{Canvas: img}).WriteTo(&out); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

func buildPanelPlot(panel Panel, payload Payload, isBottom bool) (*plot.Plot, error) {
	p := plot.New()
	p.Title.Text = panel.Title
	p.Title.TextStyle.Font.Size = vg.Points(8.5)
	p.Title.Padding = vg.Points(2)
	p.X.Min, p.X.Max = payload.MinX, payload.MaxX
	p.X.Tick.Label.Font.Size = vg.Points(7)
	p.Y.Tick.Label.Font.Size = vg.Points(7)
	p.Y.Tick.Length = vg.Points(3)

	switch {
	case !isBottom:
		p.X.Tick.Marker = plot.ConstantTicks(nil)
		p.X.Tick.Length = 0
	case payload.Time:
		layout := "15:04:05"
		if payload.MaxX-payload.MinX > float64(24*time.Hour/time.Millisecond) {
			layout = "01-02 15:04"
		}
		// Scripts get epoch ms from Date.parse, which reads naive timestamps as local time.
		p.X.Tick.Marker = plot.TimeTicks{Format: layout, Time: func(v float64) time.Time {
			return time.UnixMilli(int64(math.Round(v))).Local()
		}}
	}

	yMin, yMax := panelYRange(panel)
	if panel.Log {
		p.Y.Scale = plot.LogScale{}
		p.Y.Tick.Marker = plot.LogTicks{Prec: -1}
		p.Y.Min, p.Y.Max = yMin*0.85, yMax*1.25
	} else {
		pad := (yMax - yMin) * 0.1
		if pad == 0 {
			pad = 1
		}
		p.Y.Min, p.Y.Max = yMin-pad, yMax+pad
	}

	if len(panel.Env) > 0 {
		p.Add(envelopePlotter(panel.Env))
		mean := make(plotter.XYs, len(panel.Env))
		for i, e := range panel.Env {
			mean[i] = plotter.XY{X: e[0], Y: e[3]}
		}
		line, err := plotter.NewLine(mean)
		if err != nil {
			return nil, err
		}
		line.Color = meanColor
		line.Width = vg.Points(1.1)
		p.Add(line)
	}
	p.Add(percentilePlotter{p50: panel.P50, p99: panel.P99})
	p.Add(marksPlotter(panel.Marks))
	return p, nil
}

// panelYRange returns the finite y range of the panel. A log panel ignores values <= 0.
func panelYRange(panel Panel) (float64, float64) {
	yMin, yMax := math.Inf(1), math.Inf(-1)
	consider := func(v float64) {
		if math.IsNaN(v) || math.IsInf(v, 0) || (panel.Log && v <= 0) {
			return
		}
		yMin, yMax = math.Min(yMin, v), math.Max(yMax, v)
	}
	for _, e := range panel.Env {
		consider(e[1])
		consider(e[2])
	}
	for _, v := range []*float64{panel.P50, panel.P99} {
		if v != nil {
			consider(*v)
		}
	}
	switch {
	case math.IsInf(yMin, 1) && panel.Log:
		return 1, 10
	case math.IsInf(yMin, 1):
		return 0, 1
	case panel.Log && yMax <= yMin:
		return yMin, yMin * 10
	}
	return yMin, yMax
}

// envelopePlotter fills the min/max band. Single-point spikes stay visible.
type envelopePlotter [][4]float64

func (e envelopePlotter) Plot(c draw.Canvas, plt *plot.Plot) {
	trX, trY := plt.Transforms(&c)
	poly := make([]vg.Point, 0, len(e)*2)
	for _, pt := range e {
		poly = append(poly, vg.Point{X: trX(pt[0]), Y: trY(pt[2])})
	}
	for i := len(e) - 1; i >= 0; i-- {
		poly = append(poly, vg.Point{X: trX(e[i][0]), Y: trY(e[i][1])})
	}
	if len(e) == 1 {
		c.StrokeLine2(draw.LineStyle{Color: bandColor, Width: vg.Points(3)}, poly[0].X, poly[0].Y, poly[1].X, poly[1].Y)
		return
	}
	c.FillPolygon(bandColor, c.ClipPolygonXY(poly))
	// Outline the max edge. A spike one column wide is too faint as fill only.
	c.StrokeLines(draw.LineStyle{Color: edgeColor, Width: vg.Points(0.8)}, c.ClipLinesXY(poly[:len(e)])...)
}

// percentilePlotter draws dashed P50 and P99 lines. P50 is labelled at the left, P99 at the right.
type percentilePlotter struct{ p50, p99 *float64 }

func (pp percentilePlotter) Plot(c draw.Canvas, plt *plot.Plot) {
	_, trY := plt.Transforms(&c)
	ref := func(val *float64, name string, col color.Color, left bool) {
		if val == nil || math.IsNaN(*val) || math.IsInf(*val, 0) || (plt.Y.Scale == plot.LogScale{} && *val <= 0) {
			return
		}
		y := trY(*val)
		if y < c.Min.Y || y > c.Max.Y {
			return
		}
		dash := draw.LineStyle{Color: col, Width: vg.Points(0.8), Dashes: []vg.Length{vg.Points(3), vg.Points(2)}}
		c.StrokeLine2(dash, c.Min.X, y, c.Max.X, y)

		label := name + " " + formatCompact(*val)
		ts := plt.Y.Tick.Label
		ts.Color = col
		ts.YAlign = draw.YBottom
		w, h := ts.Width(label), ts.Height(label)
		x := c.Min.X + vg.Points(2)
		ts.XAlign = draw.XLeft
		if !left {
			x = c.Max.X - vg.Points(2) - w
		}
		ly := y + vg.Points(1)
		if ly+h > c.Max.Y {
			ly = y - h - vg.Points(1)
		}
		// Draw a white box behind the label so the band does not hide it.
		c.FillPolygon(color.White, []vg.Point{{X: x - 1, Y: ly}, {X: x + w + 1, Y: ly}, {X: x + w + 1, Y: ly + h}, {X: x - 1, Y: ly + h}})
		c.FillText(ts, vg.Point{X: x, Y: ly}, label)
	}
	ref(pp.p50, "P50", p50Color, true)
	ref(pp.p99, "P99", p99Color, false)
}

// marksPlotter draws short red ticks along the bottom of the panel.
type marksPlotter []float64

func (m marksPlotter) Plot(c draw.Canvas, plt *plot.Plot) {
	trX, _ := plt.Transforms(&c)
	style := draw.LineStyle{Color: markColor, Width: vg.Points(1.2)}
	for _, v := range m {
		if x := trX(v); x >= c.Min.X && x <= c.Max.X {
			c.StrokeLine2(style, x, c.Min.Y, x, c.Min.Y+vg.Points(7))
		}
	}
}

func formatCompact(v float64) string {
	switch abs := math.Abs(v); {
	case abs >= 1e6:
		return fmt.Sprintf("%.1fM", v/1e6)
	case abs >= 1e3:
		return fmt.Sprintf("%.1fk", v/1e3)
	case abs == math.Trunc(abs):
		return fmt.Sprintf("%.0f", v)
	case abs >= 10:
		return fmt.Sprintf("%.1f", v)
	default:
		return fmt.Sprintf("%.2f", v)
	}
}
