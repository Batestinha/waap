import type {
  BaseRecord,
  CreateParams,
  CustomParams,
  DataProvider,
  DeleteOneParams,
  GetListParams,
  GetOneParams,
  UpdateParams
} from '@refinedev/core';
import { api } from './client';

type ResourceEndpoint = Record<string, string>;

export function createOperatorDataProvider(endpoints: ResourceEndpoint): DataProvider {
  const pathFor = (resource: string) => endpoints[resource] ?? `/api/v1/${encodeURIComponent(resource)}`;

  return {
    getApiUrl: () => '/api/v1',
    async getList<TData extends BaseRecord = BaseRecord>(params: GetListParams) {
      const { resource, pagination } = params;
      const url = new URL(pathFor(resource), window.location.origin);
      if (pagination?.currentPage) {
        url.searchParams.set('page', String(pagination.currentPage));
      }
      if (pagination?.pageSize) {
        url.searchParams.set('limit', String(pagination.pageSize));
      }
      const payload = await api<unknown>(`${url.pathname}${url.search}`);
      const data = normalizeList(payload) as TData[];
      return { data, total: data.length };
    },
    async getOne<TData extends BaseRecord = BaseRecord>(params: GetOneParams) {
      const { resource, id } = params;
      const payload = await api<TData>(`${pathFor(resource).replace(/\/$/, '')}/${encodeURIComponent(String(id))}`);
      return { data: payload };
    },
    async create<TData extends BaseRecord = BaseRecord, TVariables = Record<string, unknown>>(params: CreateParams<TVariables>) {
      const { resource, variables } = params;
      const payload = await api<TData>(pathFor(resource), { method: 'POST', bodyJson: variables });
      return { data: payload };
    },
    async update<TData extends BaseRecord = BaseRecord, TVariables = Record<string, unknown>>(params: UpdateParams<TVariables>) {
      const { resource, id, variables } = params;
      const payload = await api<TData>(`${pathFor(resource).replace(/\/$/, '')}/${encodeURIComponent(String(id))}`, {
        method: 'PATCH',
        bodyJson: variables
      });
      return { data: payload };
    },
    async deleteOne<TData extends BaseRecord = BaseRecord, TVariables = Record<string, unknown>>(params: DeleteOneParams<TVariables>) {
      const { resource, id } = params;
      const payload = await api<TData>(`${pathFor(resource).replace(/\/$/, '')}/${encodeURIComponent(String(id))}`, {
        method: 'DELETE'
      });
      return { data: payload };
    },
    async custom<TData extends BaseRecord = BaseRecord, TQuery = unknown, TPayload = unknown>(params: CustomParams<TQuery, TPayload>) {
      const { url, method, payload, query } = params;
      const requestUrl = new URL(url, window.location.origin);
      if (query && typeof query === 'object') {
        for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
          if (value !== undefined && value !== null && value !== '') {
            requestUrl.searchParams.set(key, String(value));
          }
        }
      }
      const data = await api<TData>(`${requestUrl.pathname}${requestUrl.search}`, {
        method,
        ...(payload !== undefined ? { bodyJson: payload } : {})
      });
      return { data };
    }
  };
}

function normalizeList(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (!value || typeof value !== 'object') {
    return [];
  }
  const record = value as Record<string, unknown>;
  for (const key of ['rows', 'items', 'data', 'results', 'profiles', 'groups', 'plugins', 'controls', 'actions']) {
    const next = record[key];
    if (Array.isArray(next)) {
      return next;
    }
  }
  return [record];
}
