/** 变量插值：支持 `${VAR}` 与 `$VAR`，`$$`、`$!` 转义，`!` 前缀禁用；变量缺失返回 undefined。语义与 pi-providers-manager 的 resolveSecret 一致。 */
export function resolveSecret(
	value: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	if (!value || value.startsWith("!")) return undefined;

	let result = "";
	for (let i = 0; i < value.length;) {
		if (value[i] !== "$") {
			result += value[i++];
			continue;
		}

		const next = value[i + 1];
		if (next === "$" || next === "!") {
			result += next;
			i += 2;
			continue;
		}

		if (next === "{") {
			const end = value.indexOf("}", i + 2);
			if (end === -1) {
				result += value[i++];
				continue;
			}
			const name = value.slice(i + 2, end);
			if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
				if (!env[name]) return undefined;
				result += env[name];
			} else {
				result += value.slice(i, end + 1);
			}
			i = end + 1;
			continue;
		}

		const name = value.slice(i + 1).match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0];
		if (!name) {
			result += value[i++];
			continue;
		}
		if (!env[name]) return undefined;
		result += env[name];
		i += name.length + 1;
	}

	return result;
}

/** 变量名清单，供面板提示缺哪一个变量。 */
export function secretVariables(value: string | undefined): string[] {
	if (!value || value.startsWith("!")) return [];
	const found: string[] = [];
	for (let i = 0; i < value.length; i++) {
		if (value[i] !== "$") continue;
		const next = value[i + 1];
		if (next === "$" || next === "!") {
			i++;
			continue;
		}
		if (next === "{") {
			const end = value.indexOf("}", i + 2);
			if (end === -1) continue;
			const name = value.slice(i + 2, end);
			if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) found.push(name);
			i = end;
			continue;
		}
		const name = value.slice(i + 1).match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0];
		if (name) {
			found.push(name);
			i += name.length;
		}
	}
	return found;
}
