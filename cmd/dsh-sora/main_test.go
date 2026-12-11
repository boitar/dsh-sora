package main

import (
	"reflect"
	"testing"
)

func TestFilterDSHHomeArgs(t *testing.T) {
	in := []string{"--port", "4000", "--dsh-home", "/old/dsh", "--open-setup", "--dsh-home=/other", "-dsh-home", "/x", "-dsh-home=/y", "--disable-gpu"}
	got := filterDSHHomeArgs(in)
	want := []string{"--port", "4000", "--open-setup", "--disable-gpu"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("filterDSHHomeArgs() = %v, want %v", got, want)
	}
}
