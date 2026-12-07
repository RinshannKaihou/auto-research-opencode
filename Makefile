.PHONY: test test-plugin typecheck check-line-budget

test: test-plugin typecheck check-line-budget

test-plugin:
	cd plugin && bun test

typecheck:
	cd plugin && node_modules/.bin/tsc -p tsconfig.json --noEmit

check-line-budget:
	@python3 -c 'import pathlib, sys; files=[p for p in pathlib.Path("plugin").rglob("*") if p.suffix in {".ts",".tsx"} and "node_modules" not in p.parts and "test" not in p.parts]; total=sum(len(p.read_text().splitlines()) for p in files); print(f"Production lines: {total} / 9614 budget ({len(files)} files)"); sys.exit(0 if total <= 9614 else 1)'
