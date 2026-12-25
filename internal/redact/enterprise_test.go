package redact

import (
	"strings"
	"testing"
)

func TestPrivateIPCategorySeparation(t *testing.T) {
	Forget()
	defer Forget()

	text := "lan1=10.12.34.56 lan2 172.16.8.9 lan3: 192.168.1.42 " +
		"loop 127.0.0.1 doc1 192.0.2.10 doc2 198.51.100.20 doc3 203.0.113.30 " +
		"link 169.254.1.2 pub 45.76.12.34 ver=v10.0.0.1 eq==10.0.0.2 version 192.168.1.1"

	// Default: private_ip is OFF even when Personal is ON.
	outDefault, _ := Mask(text, Options{Personal: true})
	if !strings.Contains(outDefault, "10.12.34.56") || !strings.Contains(outDefault, "192.168.1.42") {
		t.Fatalf("private_ip should be OFF by default, got: %s", outDefault)
	}

	// Enable private_ip only: masks RFC 1918, leaves loopback/doc/link-local/public/version untouched.
	var hits []Hit
	outPriv, _ := Mask(text, Options{
		Personal: true,
		Kinds:    map[string]bool{"private_ip": true, "ip": false},
		Seen:     func(h Hit) { hits = append(hits, h) },
	})
	for _, mustMask := range []string{"10.12.34.56", "172.16.8.9", "192.168.1.42"} {
		if strings.Contains(outPriv, mustMask) {
			t.Errorf("expected private IP %s to be masked, got: %s", mustMask, outPriv)
		}
	}
	for _, mustKeep := range []string{"127.0.0.1", "192.0.2.10", "198.51.100.20", "203.0.113.30", "169.254.1.2", "45.76.12.34", "v10.0.0.1", "version 192.168.1.1"} {
		if !strings.Contains(outPriv, mustKeep) {
			t.Errorf("expected %q to stay unmasked when only private_ip is on, got: %s", mustKeep, outPriv)
		}
	}
	for _, h := range hits {
		if h.Kind != "PRIVATE_IP" {
			t.Errorf("unexpected hit kind %q, want PRIVATE_IP", h.Kind)
		}
		if !strings.HasPrefix(h.Placeholder, "{{PRIVATE_IP_") {
			t.Errorf("unexpected placeholder %q for PRIVATE_IP", h.Placeholder)
		}
	}

	// Enable public ip only: masks 45.76.12.34, leaves RFC 1918 untouched.
	Forget()
	outPub, _ := Mask(text, Options{
		Personal: true,
		Kinds:    map[string]bool{"private_ip": false, "ip": true},
	})
	if strings.Contains(outPub, "45.76.12.34") {
		t.Errorf("expected public IP 45.76.12.34 to be masked, got: %s", outPub)
	}
	if !strings.Contains(outPub, "10.12.34.56") || !strings.Contains(outPub, "192.168.1.42") {
		t.Errorf("private IPs should not be masked when only public ip is enabled, got: %s", outPub)
	}
}

func TestSessionIsolationKnownAndKeepKeyForm(t *testing.T) {
	secret := "sk-" + "proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456"
	pw := "Tr0ub4dor&3Secret!"

	s1 := NewSession()
	s2 := NewSession()

	opts := Options{
		Secrets: true,
		Shape:   true,
	}

	// Turn 1 in session 1: masks both secret (shape-preserving) and labeled password.
	out1, hits1, phMap1 := s1.MaskTexts([]string{"api=" + secret + " DB_PASSWORD=" + pw}, opts)
	if strings.Contains(out1[0], secret) || strings.Contains(out1[0], pw) {
		t.Fatalf("turn 1 leaked secret/pw: %s", out1[0])
	}
	var shapedKey string
	for _, h := range hits1 {
		if h.Kind == "API_KEY" {
			shapedKey = h.Placeholder
			if !h.Shape || !strings.HasPrefix(h.Placeholder, "sk-proj-") {
				t.Fatalf("expected shape-preserving sk-proj- placeholder, got %+v", h)
			}
		}
	}
	if shapedKey == "" {
		t.Fatalf("missing API_KEY hit: %+v", hits1)
	}
	if phMap1[shapedKey] != secret {
		t.Fatalf("phMap1[%q] = %q, want %q", shapedKey, phMap1[shapedKey], secret)
	}

	// Turn 2 in session 1: prefixless re-catch of pw via session-scoped known state!
	out2, hits2, _ := s1.MaskTexts([]string{"The value mentioned earlier was " + pw + " verbatim."}, opts)
	if strings.Contains(out2[0], pw) {
		t.Fatalf("turn 2 failed prefixless known re-catch: %s", out2[0])
	}
	if len(hits2) == 0 || hits2[0].By != ByKnown {
		t.Fatalf("expected ByKnown hit in turn 2, got %+v", hits2)
	}

	// Session 2 MUST NOT know pw from session 1, and MUST generate a different placeholder for secret!
	outS2, _, _ := s2.MaskTexts([]string{"Unrelated text mentioning " + pw + " alone."}, opts)
	if !strings.Contains(outS2[0], pw) {
		t.Fatalf("session 2 should NOT inherit known values from session 1, got: %s", outS2[0])
	}
	_, hitsS2Key, _ := s2.MaskTexts([]string{secret}, opts)
	if len(hitsS2Key) != 1 || hitsS2Key[0].Placeholder == shapedKey {
		t.Fatalf("session 2 should generate distinct placeholder from session 1: s1=%q s2=%+v", shapedKey, hitsS2Key)
	}

	// Session Reset wipes known values.
	s1.Reset()
	outAfterReset, _, _ := s1.MaskTexts([]string{"After reset " + pw + " alone."}, opts)
	if !strings.Contains(outAfterReset[0], pw) {
		t.Fatalf("after Reset, session 1 should not remember pw, got: %s", outAfterReset[0])
	}
}

func TestAllowHashesAndActions(t *testing.T) {
	hmacKey := []byte("0123456789abcdef0123456789abcdef")
	allowedKey := "sk-" + "proj-AllowMe1234567890AbCdEfGhIjKlMn"
	blockedKey := "sk-" + "proj-BlockMe1234567890AbCdEfGhIjKlMn"

	digest := AllowHashHex(hmacKey, allowedKey)
	if digest == "" {
		t.Fatal("expected non-empty AllowHashHex")
	}

	sess := NewSession()
	opts := Options{
		Secrets:      true,
		AllowHashKey: hmacKey,
		AllowHashes:  map[string]struct{}{digest: {}},
		Actions:      map[string]string{"API_KEY": Block},
	}

	out, hits, _ := sess.MaskTexts([]string{"ok=" + allowedKey + " bad=" + blockedKey}, opts)
	if !strings.Contains(out[0], allowedKey) {
		t.Fatalf("allowedKey should bypass masking via AllowHashes: %s", out[0])
	}
	if strings.Contains(out[0], blockedKey) {
		t.Fatalf("blockedKey should be masked: %s", out[0])
	}
	if len(hits) != 1 || hits[0].Action != Block || hits[0].Kind != "API_KEY" {
		t.Fatalf("expected 1 Block hit for blockedKey, got %+v", hits)
	}
}
