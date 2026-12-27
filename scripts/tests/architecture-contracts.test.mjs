import assert from "node:assert/strict";
import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function toPosix(p) {
	return p.split(path.sep).join("/");
}

function readUtf8(rel) {
	return fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
}

function isSafeRepoRelative(rel) {
	if (typeof rel !== "string" || !rel || rel.startsWith("/") || rel.startsWith("~") || rel.includes("\\")) return false;
	if (rel.split("/").includes("..")) return false;
	const resolved = path.resolve(ROOT, rel);
	const back = path.relative(ROOT, resolved);
	return back === "" || (!back.startsWith("..") && !path.isAbsolute(back));
}

function expandGlob(pattern) {
	assert.ok(isSafeRepoRelative(pattern), `unsafe repo-relative path: ${pattern}`);
	if (!pattern.includes("*")) {
		const abs = path.resolve(ROOT, pattern);
		assert.ok(fs.existsSync(abs), `missing path: ${pattern}`);
		return [pattern];
	}
	const parts = pattern.split("/");
	let dirs = [""];
	for (let i = 0; i < parts.length; i += 1) {
		const seg = parts[i];
		const isLast = i === parts.length - 1;
		const rx = new RegExp(`^${seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+")}$`);
		const next = [];
		for (const d of dirs) {
			const absDir = d ? path.join(ROOT, d) : ROOT;
			if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) continue;
			for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
				if (ent.name === ".git" || ent.name === "node_modules" || ent.name === ".worktrees") continue;
				if (!rx.test(ent.name)) continue;
				if (!isLast && !ent.isDirectory()) continue;
				if (isLast && !ent.isFile()) continue;
				next.push(d ? `${d}/${ent.name}` : ent.name);
			}
		}
		dirs = next;
	}
	assert.ok(dirs.length > 0, `empty glob: ${pattern}`);
	return dirs.sort();
}

function stripTsComments(src) {
	return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function extractTsImports(src) {
	const cleaned = stripTsComments(src);
	const found = [];
	const staticRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
	const dynRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
	let m;
	while ((m = staticRe.exec(cleaned)) !== null) found.push(m[1]);
	while ((m = dynRe.exec(cleaned)) !== null) found.push(m[1]);
	return found;
}

function extractQuotedArray(src, constName) {
	const re = new RegExp(`export\\s+const\\s+${constName}[^=]*=\\s*\\[([\\s\\S]*?)\\]\\s*(?:as\\s+const)?;`);
	const match = src.match(re);
	assert.ok(match, `unable to locate exported array ${constName}`);
	return [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
}

const contracts = JSON.parse(readUtf8("architecture/contracts.json"));
const ssot = JSON.parse(readUtf8("contracts/domain_ssot.json"));

test("architecture/contracts.json and domain_ssot.json headers, safe containment, and path resolution", () => {
	assert.equal(contracts.schemaVersion, 2);
	assert.equal(contracts.repo, "jjongguet/gjc-plugin");
	assert.equal(ssot.schemaVersion, "jjongguet.domain-ssot/v2");
	assert.equal(ssot.repo, contracts.repo);
	assert.equal(ssot.ownerHost, "mbp");
	assert.equal(ssot.openapi_ref, null);

	// Negative path-containment self-test (no home-path literals)
	assert.equal(isSafeRepoRelative("/etc/passwd"), false);
	assert.equal(isSafeRepoRelative("../outside"), false);

	const coreSet = new Set(contracts.corePaths.flatMap(expandGlob));
	const portSet = new Set((contracts.portPaths || []).flatMap(expandGlob));
	const shellSet = new Set(contracts.shellPaths.flatMap(expandGlob));

	for (const p of coreSet) {
		assert.ok(!portSet.has(p) && !shellSet.has(p), `layer overlap on ${p}`);
	}
	for (const p of portSet) {
		assert.ok(!shellSet.has(p), `layer overlap on ${p}`);
	}
	for (const ic of contracts.implicitCouplings) {
		for (const p of [...ic.watchPaths, ...ic.coupledPaths, ...(ic.tests || [])]) expandGlob(p);
	}
	for (const ref of ssot.external_ssot_refs) {
		if (ref.path && !ref.repo) expandGlob(ref.path);
	}
});

test("corePaths pure zero-I/O import boundary + negative self-test", () => {
	const forbidden = new Set(contracts.forbiddenCoreImports);
	const shellSet = new Set(contracts.shellPaths.flatMap(expandGlob));

	// Negative self-test: forbidden & shell imports caught; block comment ignored
	const neg = extractTsImports('/* import x from "express"; */\nimport fs from "node:fs";\nimport { r } from "./runner.js";\n');
	assert.ok(neg.includes("node:fs"));
	assert.ok(neg.includes("./runner.js"));
	assert.ok(!neg.includes("express"));

	for (const rel of contracts.corePaths) {
		const imports = extractTsImports(readUtf8(rel));
		for (const spec of imports) {
			assert.ok(!forbidden.has(spec), `${rel} imports forbidden module ${spec}`);
			if (spec.startsWith(".")) {
				let resolved = toPosix(path.relative(ROOT, path.resolve(path.dirname(path.join(ROOT, rel)), spec)));
				if (resolved.endsWith(".js") && fs.existsSync(path.join(ROOT, resolved.replace(/\.js$/, ".ts")))) {
					resolved = resolved.replace(/\.js$/, ".ts");
				}
				assert.ok(!shellSet.has(resolved), `${rel} imports shell module ${resolved}`);
			} else {
				assert.ok(isBuiltin(spec), `${rel} imports non-builtin package ${spec}`);
			}
		}
	}
});

test("live manifests, standard.json, shared reason enums, notice budgets, and CI pins match domain_ssot.json", () => {
	const index = JSON.parse(readUtf8("gjc-plugin.json"));
	const pluginNames = index.plugins.map((p) => p.split("/")[0]);
	assert.equal(pluginNames.length, ssot.policies_and_budgets.plugin_count);
	assert.deepEqual([...pluginNames].sort(), [...ssot.allowlists.plugins].sort());

	for (const mp of index.plugins) {
		const manifest = JSON.parse(readUtf8(mp));
		const dirName = mp.split("/")[0];
		assert.equal(ssot.domain_entities.PluginBundleIndex.plugins[dirName], manifest.version);
	}

	const standard = JSON.parse(readUtf8("standard.json"));
	assert.equal(standard.standard_version, ssot.policies_and_budgets.standard_version);
	assert.ok(standard.profiles.includes(ssot.policies_and_budgets.standard_profile));
	assert.deepEqual(standard.checks, ssot.allowlists.standard_checks);

	const rootPkg = JSON.parse(readUtf8("package.json"));
	assert.equal(rootPkg.version, ssot.policies_and_budgets.version);
	const rootDeps = { ...(rootPkg.dependencies || {}), ...(rootPkg.devDependencies || {}) };
	for (const srv of ["express", "next", "fastify"]) {
		assert.equal(srv in rootDeps, false, `root package.json must not depend on ${srv}`);
	}

	const oa = JSON.parse(readUtf8("jev-advisor/semantic.openapi.json"));
	assert.ok(String(oa.openapi).startsWith("3."));

	const dcSrc = readUtf8("shared/lib/decision-contract.ts");
	assert.deepEqual(ssot.error_codes.no_decision_reasons, extractQuotedArray(dcSrc, "NO_DECISION_REASONS"));

	const resSrc = readUtf8("shared/lib/results.ts");
	assert.deepEqual(ssot.error_codes.ui_scenario_reasons, extractQuotedArray(resSrc, "RESULTS_UI_SCENARIO_REASONS"));

	const noticeSrc = readUtf8("memory-dream/lib/notice.ts");
	const maxBytes = Number((noticeSrc.match(/MAX_NOTICE_BYTES\s*=\s*(\d+)/) || [])[1]);
	const maxLines = Number((noticeSrc.match(/MAX_NOTICE_LINES\s*=\s*(\d+)/) || [])[1]);
	assert.equal(ssot.policies_and_budgets.memory_dream_notice_max_bytes, maxBytes);
	assert.equal(ssot.policies_and_budgets.memory_dream_notice_max_lines, maxLines);

	const ciYml = readUtf8(".github/workflows/ci.yml");
	assert.ok(ciYml.includes(`bun-version: "${ssot.allowlists.pinned_tools.bun}"`));
	assert.ok(ciYml.includes(`node-version: "${ssot.allowlists.pinned_tools.node}"`));
});
