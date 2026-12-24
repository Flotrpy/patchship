// Package patchship lets you write an API handler for PatchShip in Go.
//
//	func main() {
//		patchship.Run(func(r patchship.Request) patchship.Response {
//			return patchship.JSON(map[string]string{"hello": r.Query["name"]})
//		})
//	}
//
// Put it in handlers/hello and save. It answers at /api/hello.
package patchship

import (
	"encoding/json"
	"io"
	"os"
)

// Request is what the visitor sent. Header names are lowercase.
type Request struct {
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Query   map[string]string `json:"query"`
	Headers map[string]string `json:"headers"`
	Body    string            `json:"body"`
}

// JSON reads the body into value.
func (r Request) JSON(value any) error {
	return json.Unmarshal([]byte(r.Body), value)
}

// Response is what the visitor gets. A Status of 0 means 200.
type Response struct {
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers"`
	Body    string            `json:"body"`
}

// Text answers with plain text.
func Text(body string) Response {
	return Response{200, map[string]string{"content-type": "text/plain; charset=utf-8"}, body}
}

// JSON answers with value as JSON.
func JSON(value any) Response {
	body, err := json.Marshal(value)
	if err != nil {
		return Text(err.Error()).WithStatus(500)
	}
	return Response{200, map[string]string{"content-type": "application/json"}, string(body)}
}

// WithStatus returns the response with another status.
func (r Response) WithStatus(status int) Response {
	r.Status = status
	return r
}

// Run reads the request, calls handler, and writes its answer. Messages written
// to os.Stderr appear in the host's logs.
func Run(handler func(Request) Response) {
	if err := serve(os.Stdin, os.Stdout, handler); err != nil {
		os.Stderr.WriteString(err.Error())
		os.Exit(1)
	}
}

func serve(in io.Reader, out io.Writer, handler func(Request) Response) error {
	input, err := io.ReadAll(in)
	if err != nil {
		return err
	}
	var request Request
	response := Response{}
	if err := json.Unmarshal(input, &request); err != nil {
		response = Text("Bad request: " + err.Error()).WithStatus(400)
	} else {
		response = handler(request)
	}
	if response.Status == 0 {
		response.Status = 200
	}
	if response.Headers == nil {
		response.Headers = map[string]string{}
	}
	return json.NewEncoder(out).Encode(response)
}
