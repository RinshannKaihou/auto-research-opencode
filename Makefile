.PHONY: test test-plugin typecheck check-line-budget

test: test-plugin typecheck check-line-budget

test-plugin:
	cd plugin && bun test

typecheck:
	cd plugin && node_modules/.bin/tsc -p tsconfig.json --noEmit

check-line-budget:
	@bun -e 'const fs=require("node:fs"),p=require("node:path");function walk(d){let r=[];for(const e of fs.readdirSync(d,{withFileTypes:true})){if(e.name==="node_modules"||e.name==="test")continue;const f=p.join(d,e.name);if(e.isDirectory())r.push(...walk(f));else if(f.endsWith(".ts")||f.endsWith(".tsx"))r.push(f)}return r}const files=walk("plugin");const total=files.reduce((n,f)=>n+fs.readFileSync(f,"utf8").split(/\r?\n/).filter((_,i,a)=>!(i===a.length-1&&a[i]==="")).length,0);console.log("Production lines: "+total+" / 9614 budget ("+files.length+" files)");process.exit(total<=9614?0:1)'
