.PHONY: install build global all

all: install build global

install:
	pnpm install

build:
	pnpm run build
	chmod +x dist/index.js

# Same as `npm link` for the bin: symlink into the active Node's global bin (already on PATH)
global:
	ln -sf "$(CURDIR)/dist/index.js" "$$(npm prefix -g)/bin/xoegit"
