/// <reference types="vite/client" />
/// <reference types="vite-plugin-svgr/client" />

interface ImportMetaEnv {
	readonly TENANT_ID?: string;
	readonly VITE_BTC_DEPOSIT_ADDRESS?: string;
	readonly VITE_BTC_NETWORK?: string;
	readonly VITE_MEMPOOL_API_URL?: string;
	readonly VITE_DATASTORE_MODE?: "local" | "remote";
	readonly VITE_API_URL?: string;
	readonly VITE_MCP_API_BASE_PATH?: string;
	// add more env vars as needed
}

interface ImportMeta {
	readonly env: ImportMetaEnv;
}
