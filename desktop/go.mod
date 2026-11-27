module lifediary/desktop

go 1.27.3

require github.com/egoist/mygo v0.10.0

require (
	github.com/ebitengine/purego v0.11.1 // indirect
	github.com/go-text/typesetting v0.3.5 // indirect
	golang.org/x/image v0.46.0 // indirect
	golang.org/x/net v0.59.0 // indirect
	golang.org/x/text v0.43.0 // indirect
)

// .mygo 由 prepare-mygo.ps1 从模块缓存复制 mygo 并打上自动填充补丁；不入库。
replace github.com/egoist/mygo => ./.mygo
