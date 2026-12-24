package patchship

import (
	"strings"
	"testing"
)

func answer(t *testing.T, input string, handler func(Request) Response) string {
	t.Helper()
	var out strings.Builder
	if err := serve(strings.NewReader(input), &out, handler); err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(out.String())
}

func TestServe(t *testing.T) {
	input := `{"method":"POST","path":"/api/a","query":{"x":"1"},"headers":{},"body":"{\"n\":2}"}`
	got := answer(t, input, func(r Request) Response {
		var body struct{ N int }
		if err := r.JSON(&body); err != nil || body.N != 2 || r.Query["x"] != "1" {
			t.Fatalf("wrong request: %+v %v", r, err)
		}
		return JSON([]int{1, 2}).WithStatus(201)
	})
	want := `{"status":201,"headers":{"content-type":"application/json"},"body":"[1,2]"}`
	if got != want {
		t.Fatalf("got %s", got)
	}
}

func TestBadInputAndEmptyResponse(t *testing.T) {
	if got := answer(t, "{", nil); !strings.Contains(got, `"status":400`) {
		t.Fatalf("got %s", got)
	}
	got := answer(t, "{}", func(Request) Response { return Response{} })
	if got != `{"status":200,"headers":{},"body":""}` {
		t.Fatalf("got %s", got)
	}
}
