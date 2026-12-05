/**
 * Local DataStore backend.
 *
 * Implements the DataStore HTTP protocol (`/data/store/v1/*`) on top of
 * `localStorage` so the platform can run fully self-contained when the
 * remote DataStore service is not reachable (local dev, offline demo).
 *
 * The wire protocol is defined by `common.ts` (request/response types) and
 * the record encoding by `CreateData` / `CreateValue` / `ParseValue` in
 * `client.ts`. Records are persisted in their structured `Value[]` form so
 * responses match the remote service byte-for-byte at the protocol level.
 */

import { DataType, Direction, SimpleSelector, MultiSelector } from "./common";
import type {
	AllRequest,
	AllResponse,
	CountRankedListRequest,
	CountRankedListResponse,
	DeleteRequest,
	DeleteResponse,
	GetRequest,
	GetResponse,
	IncreaseCounterRequest,
	IncreaseCounterResponse,
	Index,
	InsertRequest,
	InsertResponse,
	ListRequest,
	ListResponse,
	MGetRequest,
	MGetResponse,
	MSetRequest,
	MSetResponse,
	PurgeRequest,
	PurgeResponse,
	SetRequest,
	SetResponse,
	SimpleFilter,
	MultiFilter,
	Value,
	Filter,
} from "./common";

const STORAGE_PREFIX = "casino-datastore";
const ID_LENGTH = 32;
const SYSTEM_ACTOR = "local-store";

type Scalar = string | number | boolean;

interface StoredRecord {
	values: Value[];
}

function scalarOf(value: Value | undefined): Scalar | undefined {
	if (!value) return undefined;
	switch (value.type) {
		case DataType.string:
			return value.string;
		case DataType.number:
			return value.number;
		case DataType.boolean:
			return value.boolean;
		case DataType.enumeration:
			return value.enumeration;
		default:
			return undefined;
	}
}

function numericCoerce(input: Scalar | undefined): number | undefined {
	if (typeof input === "number") return input;
	if (typeof input === "string" && input.trim() !== "" && !Number.isNaN(Number(input))) {
		return Number(input);
	}
	return undefined;
}

function looseEqual(a: Scalar | undefined, b: Scalar | undefined): boolean {
	if (a === undefined || b === undefined) return a === b;
	const na = numericCoerce(a);
	const nb = numericCoerce(b);
	if (na !== undefined && nb !== undefined) return na === nb;
	return String(a) === String(b);
}

function compareScalars(a: Scalar, b: Scalar): number {
	const na = numericCoerce(a);
	const nb = numericCoerce(b);
	if (na !== undefined && nb !== undefined) return na - nb;
	const sa = String(a);
	const sb = String(b);
	return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function generateId(): string {
	const bytes = new Uint8Array(16);
	if (typeof crypto !== "undefined" && crypto.getRandomValues) {
		crypto.getRandomValues(bytes);
	} else {
		for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
	}
	return Array.from(bytes)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("")
		.slice(0, ID_LENGTH);
}

function nowSeconds(): string {
	return Math.floor(Date.now() / 1000).toString();
}

class LocalDataStore {
	private cache = new Map<string, StoredRecord[]>();

	private key(request: {
		namespace: string;
		name: string;
		version: string;
	}): string {
		return `${STORAGE_PREFIX}:${request.namespace}:${request.name}:${request.version}`;
	}

	private load(request: { namespace: string; name: string; version: string }): StoredRecord[] {
		const key = this.key(request);
		if (this.cache.has(key)) return this.cache.get(key)!;
		let records: StoredRecord[] = [];
		try {
			const raw = localStorage.getItem(key);
			if (raw) records = JSON.parse(raw) as StoredRecord[];
		} catch (error) {
			console.warn("[local-store] failed to read", key, error);
			records = [];
		}
		this.cache.set(key, records);
		return records;
	}

	private save(request: { namespace: string; name: string; version: string }, records: StoredRecord[]): void {
		const key = this.key(request);
		this.cache.set(key, records);
		try {
			localStorage.setItem(key, JSON.stringify(records));
		} catch (error) {
			console.warn("[local-store] failed to persist", key, error);
		}
	}

	private matchesIndex(record: Value[], index: Index | undefined): boolean {
		if (!index) return true;
		const fields = index.fields || [];
		const values = index.values || [];
		for (let i = 0; i < fields.length; i++) {
			const field = fields[i];
			const expected = scalarOf(values[i]);
			const actual = scalarOf(record.find((v) => v.name === field));
			if (!looseEqual(actual, expected)) return false;
		}
		return true;
	}

	private matchSimple(record: Value[], filter: SimpleFilter): boolean {
		const actual = scalarOf(record.find((v) => v.name === filter.field));
		const expected = scalarOf(filter.value);
		switch (filter.symbol) {
			case SimpleSelector.equal:
				return looseEqual(actual, expected);
			case SimpleSelector.not_equal:
				return !looseEqual(actual, expected);
			case SimpleSelector.similar: {
				if (actual === undefined || expected === undefined) return false;
				return String(actual).toLowerCase().includes(String(expected).toLowerCase());
			}
			case SimpleSelector.not_similar: {
				if (actual === undefined || expected === undefined) return actual === expected;
				return !String(actual).toLowerCase().includes(String(expected).toLowerCase());
			}
			case SimpleSelector.match: {
				if (actual === undefined || expected === undefined) return false;
				try {
					return new RegExp(String(expected)).test(String(actual));
				} catch {
					return false;
				}
			}
			case SimpleSelector.not_match: {
				if (actual === undefined || expected === undefined) return true;
				try {
					return !new RegExp(String(expected)).test(String(actual));
				} catch {
					return true;
				}
			}
			case SimpleSelector.greater:
			case SimpleSelector.greater_or_equal:
			case SimpleSelector.less:
			case SimpleSelector.less_or_equal: {
				if (actual === undefined || expected === undefined) return false;
				const cmp = compareScalars(actual, expected);
				if (filter.symbol === SimpleSelector.greater) return cmp > 0;
				if (filter.symbol === SimpleSelector.greater_or_equal) return cmp >= 0;
				if (filter.symbol === SimpleSelector.less) return cmp < 0;
				return cmp <= 0;
			}
			case SimpleSelector.in: {
				const options = (filter.value?.array || []).map((item) => scalarOf(item));
				return options.some((option) => looseEqual(actual, option));
			}
			case SimpleSelector.not_in: {
				const options = (filter.value?.array || []).map((item) => scalarOf(item));
				return !options.some((option) => looseEqual(actual, option));
			}
			case SimpleSelector.not:
				return !looseEqual(actual, expected);
			case SimpleSelector.exists:
				return actual !== undefined;
			case SimpleSelector.not_exists:
				return actual === undefined;
			default:
				return false;
		}
	}

	private matchesFilter(record: Value[], filter: Filter | undefined): boolean {
		if (!filter) return true;
		const simples = filter.simples || [];
		const multiples = filter.multiples || [];

		for (const simple of simples) {
			if (!this.matchSimple(record, simple)) return false;
		}

		for (const multiple of multiples) {
			const inner = multiple.value || [];
			switch (multiple.symbol) {
				case MultiSelector.and:
					if (!inner.every((simple) => this.matchSimple(record, simple))) return false;
					break;
				case MultiSelector.or:
					if (!inner.some((simple) => this.matchSimple(record, simple))) return false;
					break;
				case MultiSelector.nor:
					if (inner.some((simple) => this.matchSimple(record, simple))) return false;
					break;
				case MultiSelector.all: {
					// array field contains all listed values
					const arrayField = record.find((v) => v.name === multiple.field);
					const items = (arrayField?.array || []).map((item) => scalarOf(item));
					const wanted = inner.map((simple) => scalarOf(simple.value));
					if (!wanted.every((want) => items.some((item) => looseEqual(item, want)))) return false;
					break;
				}
				case MultiSelector.elem_match: {
					const arrayField = record.find((v) => v.name === multiple.field);
					const items = (arrayField?.array || []).map((item) => scalarOf(item));
					if (!items.some((item) => inner.some((simple) => looseEqual(item, scalarOf(simple.value))))) return false;
					break;
				}
				case MultiSelector.size: {
					const arrayField = record.find((v) => v.name === multiple.field);
					const size = (arrayField?.array || []).length;
					if (!looseEqual(size, scalarOf(multiple.value?.[0]?.value))) return false;
					break;
				}
				default:
					return false;
			}
		}

		return true;
	}

	private applyMetadata(record: Value[], existing?: StoredRecord): Value[] {
		const values = record.map((v) => ({ ...v }));
		const ensure = (name: string, value: Scalar) => {
			const idx = values.findIndex((v) => v.name === name);
			const created = idx >= 0 ? values[idx] : undefined;
			if (created) {
				created.string = String(value);
			} else {
				values.push(CreateScalarValue(DataType.string, value, name));
			}
		};

		const keepOrCreate = (name: string, fallback: () => Scalar) => {
			const idx = values.findIndex((v) => v.name === name);
			if (idx >= 0) return; // keep provided value
			const preserved = existing ? scalarOf(existing.values.find((v) => v.name === name)) : undefined;
			if (preserved !== undefined) {
				values.push(CreateScalarValue(DataType.string, preserved, name));
			} else {
				values.push(CreateScalarValue(DataType.string, fallback(), name));
			}
		};

		keepOrCreate("id", generateId);
		keepOrCreate("data_creator", () => SYSTEM_ACTOR);
		ensure("data_updater", SYSTEM_ACTOR);
		keepOrCreate("create_time", nowSeconds);
		ensure("update_time", nowSeconds());
		return values;
	}

	private touchRecord(record: StoredRecord): void {
		const touch = (name: string, value: Scalar) => {
			const idx = record.values.findIndex((v) => v.name === name);
			if (idx >= 0) {
				record.values[idx] = CreateScalarValue(DataType.string, value, name);
			} else {
				record.values.push(CreateScalarValue(DataType.string, value, name));
			}
		};
		touch("data_updater", SYSTEM_ACTOR);
		touch("update_time", nowSeconds());
	}

	private insertRecords(request: InsertRequest): InsertResponse {
		const records = this.load(request);
		const batch = request.batch || (request.data ? [request.data] : []);
		const inserted: StoredRecord[] = batch.map((data) => ({
			values: this.applyMetadata(data.structured || []),
		}));
		const combined = [...records, ...inserted];
		this.save(request, combined);
		return { code: 0, data: { values: inserted.map((record) => ({ structured: record.values })) } };
	}

	private getRecords(request: GetRequest): GetResponse {
		const records = this.load(request);
		const matches = records.filter((record) => this.matchesIndex(record.values, request.index));
		return { code: 0, data: { values: matches.map((record) => ({ structured: record.values })) } };
	}

	private setRecords(request: SetRequest): SetResponse {
		const records = this.load(request);
		const incoming = request.data?.structured || [];
		const matches = records.filter((record) => this.matchesIndex(record.values, request.index));
		let updated: StoredRecord[] = [];

		if (matches.length > 0) {
			for (const record of matches) {
				for (const value of incoming) {
					if (!value.name) continue;
					const idx = record.values.findIndex((v) => v.name === value.name);
					if (idx >= 0) {
						record.values[idx] = { ...value };
					} else {
						record.values.push({ ...value });
					}
				}
				this.touchRecord(record); // refresh data_updater/update_time on the stored record
			}
			updated = matches;
		} else if (request.upsert) {
			const created: StoredRecord = { values: this.applyMetadata(incoming) };
			records.push(created);
			updated = [created];
		}

		this.save(request, records);
		return { code: 0, data: { values: updated.map((record) => ({ structured: record.values })) } };
	}

	private deleteRecords(request: DeleteRequest): DeleteResponse {
		const records = this.load(request);
		const kept = records.filter((record) => !this.matchesIndex(record.values, request.index));
		const removed = records.filter((record) => this.matchesIndex(record.values, request.index));
		this.save(request, kept);
		return { code: 0, data: { values: removed.map((record) => ({ structured: record.values })) } };
	}

	private listRecords(request: ListRequest): ListResponse {
		let records = this.load(request).filter((record) => this.matchesFilter(record.values, request.filter));

		if (request.sort?.orders?.length) {
			records = [...records].sort((a, b) => {
				for (const order of request.sort!.orders) {
					const av = scalarOf(a.values.find((v) => v.name === order.field));
					const bv = scalarOf(b.values.find((v) => v.name === order.field));
					if (av === undefined && bv === undefined) continue;
					if (av === undefined) return 1;
					if (bv === undefined) return -1;
					const cmp = compareScalars(av, bv);
					if (cmp !== 0) return order.symbol === Direction.descending ? -cmp : cmp;
				}
				return 0;
			});
		}

		const total = records.length;
		if (request.paginate) {
			const size = request.paginate.size || total;
			const number = request.paginate.number || 1;
			records = records.slice((number - 1) * size, number * size);
			return {
				code: 0,
				data: { values: records.map((record) => ({ structured: record.values })), page: { number, size, total } },
			};
		}

		return { code: 0, data: { values: records.map((record) => ({ structured: record.values })) } };
	}

	private increaseCounter(request: IncreaseCounterRequest): IncreaseCounterResponse {
		const records = this.load(request);
		const matches = records.filter((record) => this.matchesIndex(record.values, request.index));
		let result = 0;
		if (matches.length > 0) {
			const record = matches[0];
			const field = request.index?.fields?.[0] || "counter";
			const idx = record.values.findIndex((v) => v.name === field);
			const current = idx >= 0 ? numericCoerce(scalarOf(record.values[idx])) ?? 0 : 0;
			result = current + (request.delta ?? 1);
			if (idx >= 0) {
				record.values[idx] = CreateScalarValue(DataType.number, result, field);
			} else {
				record.values.push(CreateScalarValue(DataType.number, result, field));
			}
			this.touchRecord(record);
			this.save(request, records);
		}
		return { code: 0, data: { values: [{ structured: [CreateScalarValue(DataType.number, result, "value")] }] } };
	}

	/**
	 * Dispatch a DataStore protocol request by endpoint path.
	 * Mirrors DataStoreClient.request()'s endpoint routing so client.ts can
	 * route the whole protocol to the local backend via one call.
	 */
	handle<T>(endpoint: string, data: unknown): Promise<T> {
		const suffix = endpoint.split("/").pop() || "";
		let result: unknown;
		switch (suffix) {
			case "all":
				result = this.all(data as AllRequest);
				break;
			case "insert":
				result = this.insert(data as InsertRequest);
				break;
			case "purge":
				result = this.purge(data as PurgeRequest);
				break;
			case "get":
				result = this.get(data as GetRequest);
				break;
			case "set":
				result = this.set(data as SetRequest);
				break;
			case "delete":
				result = this.delete(data as DeleteRequest);
				break;
			case "mget":
				result = this.mGet(data as MGetRequest);
				break;
			case "mset":
				result = this.mSet(data as MSetRequest);
				break;
			case "list":
				result = this.list(data as ListRequest);
				break;
			case "increase_counter":
				result = this.increaseCounterEntry(data as IncreaseCounterRequest);
				break;
			case "count_ranked_list":
				result = this.countRankedList(data as CountRankedListRequest);
				break;
			default:
				return Promise.reject(new Error(`[local-store] unknown endpoint: ${endpoint}`));
		}
		return Promise.resolve(result as T);
	}

	all(request: AllRequest): AllResponse {
		const records = this.load(request);
		return { code: 0, data: { values: records.map((record) => ({ structured: record.values })) } };
	}

	purge(request: PurgeRequest): PurgeResponse {
		this.save(request, []);
		return { code: 0, data: { values: [] } };
	}

	insert(request: InsertRequest): InsertResponse {
		return this.insertRecords(request);
	}

	get(request: GetRequest): GetResponse {
		return this.getRecords(request);
	}

	set(request: SetRequest): SetResponse {
		return this.setRecords(request);
	}

	delete(request: DeleteRequest): DeleteResponse {
		return this.deleteRecords(request);
	}

	mGet(request: MGetRequest): MGetResponse {
		const records = this.load(request);
		const matches = records.filter((record) =>
			(request.indexes || []).some((index) => this.matchesIndex(record.values, index)),
		);
		return { code: 0, data: { values: matches.map((record) => ({ structured: record.values })) } };
	}

	mSet(request: MSetRequest): MSetResponse {
		const records = this.load(request);
		const indexes = request.indexes || [];
		const batch = request.data || [];
		const updated: StoredRecord[] = [];
		for (let i = 0; i < indexes.length; i++) {
			const matches = records.filter((record) => this.matchesIndex(record.values, indexes[i]));
			const incoming = batch[i]?.structured || [];
			if (matches.length > 0) {
				for (const record of matches) {
					for (const value of incoming) {
						if (!value.name) continue;
						const idx = record.values.findIndex((v) => v.name === value.name);
						if (idx >= 0) record.values[idx] = { ...value };
						else record.values.push({ ...value });
					}
					this.touchRecord(record);
					updated.push(record);
				}
			} else if (request.upsert) {
				const created: StoredRecord = { values: this.applyMetadata(incoming) };
				records.push(created);
				updated.push(created);
			}
		}
		this.save(request, records);
		return { code: 0, data: { values: updated.map((record) => ({ structured: record.values })) } };
	}

	list(request: ListRequest): ListResponse {
		return this.listRecords(request);
	}

	increaseCounterEntry(request: IncreaseCounterRequest): IncreaseCounterResponse {
		return this.increaseCounter(request);
	}

	countRankedList(request: CountRankedListRequest): CountRankedListResponse {
		return { code: 0, data: { values: [{ structured: [CreateScalarValue(DataType.number, 0, "count")] }] } };
	}
}

function CreateScalarValue(type: DataType, value: Scalar, name?: string): Value {
	const v: Value = { type, name, object: [], array: [] };
	if (type === DataType.number || type === DataType.enumeration) v.number = Number(value);
	else if (type === DataType.boolean) v.boolean = Boolean(value);
	else v.string = String(value);
	return v;
}

export const localStore = new LocalDataStore();

// Re-export for the wire-format compatibility used by client.ts
export { CreateScalarValue as createScalarValue };
