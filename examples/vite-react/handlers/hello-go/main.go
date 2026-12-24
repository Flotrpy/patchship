package main

import patchship "github.com/Flotrpy/patchship/sdk/go"

func main() {
	patchship.Run(func(r patchship.Request) patchship.Response {
		name := r.Query["name"]
		if name == "" {
			name = "world"
		}
		return patchship.JSON(map[string]string{"from": "Go", "hello": name})
	})
}
