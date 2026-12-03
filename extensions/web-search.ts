import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createFetchTool,
	createMapTool,
	createSearchCommand,
	createSearchTool,
	resolveConfigPath,
	SearchRuntime,
} from "../src/tools.ts";

/** 注册 web-search、web-fetch、web-map 与 /search 命令。 */
export default function (pi: ExtensionAPI) {
	const runtime = new SearchRuntime({ configPath: resolveConfigPath() });
	pi.registerTool(createSearchTool(runtime));
	pi.registerTool(createFetchTool(runtime));
	pi.registerTool(createMapTool(runtime));
	pi.registerCommand("search", createSearchCommand(runtime));
}
