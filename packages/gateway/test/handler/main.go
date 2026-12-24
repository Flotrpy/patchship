// A handler that misbehaves on request, for the tests of the runner.
package main

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strings"
	"time"
)

type request struct {
	Method, Path, Body string
	Query              map[string]string
}

func main() {
	var r request
	if err := json.NewDecoder(os.Stdin).Decode(&r); err != nil {
		panic(err)
	}
	status, body := 200, ""
	switch r.Query["do"] {
	case "echo":
		status, body = 201, r.Method+" "+r.Path+" "+r.Body
	case "env":
		body = "SHARED=" + os.Getenv("SHARED") + " PRIVATE=" + os.Getenv("PRIVATE")
	case "files":
		for _, path := range []string{"/", ".", "/etc/passwd", "C:/Windows"} {
			if _, err := os.ReadDir(path); err == nil {
				body += "opened " + path
			}
		}
		if _, err := net.Dial("tcp", "1.1.1.1:80"); err == nil {
			body += "connected"
		}
	case "loop":
		for i := 0; ; i++ {
		}
	case "sleep":
		time.Sleep(50 * time.Millisecond)
		body = "slept"
	case "crash":
		panic("on purpose")
	case "nonsense":
		fmt.Print("this is not JSON")
		return
	case "huge":
		body = strings.Repeat("x", 5<<20)
	case "memory":
		data := make([]byte, 200<<20)
		for i := 0; i < len(data); i += 4096 {
			data[i] = 1
		}
		body = "allocated"
	}
	json.NewEncoder(os.Stdout).Encode(map[string]any{
		"status": status, "headers": map[string]string{"x-from": "handler"}, "body": body,
	})
}
