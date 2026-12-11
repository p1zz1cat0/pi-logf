package main

import (
	"bytes"
	"image/png"
	"testing"
)

func TestRenderPNGSmoke(t *testing.T) {
	p50 := 12.0
	p99 := 240.0
	payload := Payload{
		Width: 512,
		Time:  true,
		MinX:  1733900400000,
		MaxX:  1733900600000,
		Panels: []Panel{
			{
				Title: "latency_ms",
				Log:   true,
				Env: [][4]float64{
					{1733900400000, 3, 41, 12.5},
					{1733900500000, 5, 250, 18.0},
					{1733900600000, 4, 30, 11.0},
				},
				P50:   &p50,
				P99:   &p99,
				Marks: []float64{1733900551000},
			},
			{
				Title: "errors",
				Log:   false,
				Env: [][4]float64{
					{1733900400000, 0, 1, 0.2},
					{1733900600000, 0, 5, 1.5},
				},
			},
		},
	}

	raw, err := renderPNG(payload)
	if err != nil {
		t.Fatalf("renderPNG failed: %v", err)
	}
	pngMagic := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}
	if !bytes.HasPrefix(raw, pngMagic) {
		t.Fatalf("output does not start with PNG magic bytes")
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("decode png config: %v", err)
	}
	if cfg.Width != 1024 || cfg.Height != 384 {
		t.Fatalf("expected 1024x384, got %dx%d", cfg.Width, cfg.Height)
	}
}
