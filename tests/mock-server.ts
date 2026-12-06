import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
	method: string;
	path: string;
	url: URL;
	headers: IncomingMessage["headers"];
	body: string;
	json?: unknown;
}

export interface MockServer {
	base: string;
	requests: RecordedRequest[];
	close(): Promise<void>;
}

export function sendJson(
	response: ServerResponse,
	status: number,
	data: unknown,
	headers: Record<string, string> = {},
): void {
	response.writeHead(status, { "content-type": "application/json", ...headers });
	response.end(JSON.stringify(data));
}

export function barrier() {
	let open!: () => void;
	const wait = new Promise<void>((resolve) => { open = resolve; });
	return { wait, open };
}

/** 本地服务记录每个请求的方法、路径、请求头与 JSON body。 */
export async function startMockServer(
	handler: (request: RecordedRequest, response: ServerResponse) => void | Promise<void>,
): Promise<MockServer> {
	const requests: RecordedRequest[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			body += chunk;
		});
		request.on("end", () => {
			const url = new URL(request.url ?? "/", "http://127.0.0.1");
			const recorded: RecordedRequest = {
				method: request.method ?? "GET",
				path: url.pathname,
				url,
				headers: request.headers,
				body,
				json: parseJson(body),
			};
			requests.push(recorded);
			void handler(recorded, response);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;
	return {
		base: `http://127.0.0.1:${address.port}`,
		requests,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

function parseJson(text: string): unknown {
	if (!text.trim()) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}
