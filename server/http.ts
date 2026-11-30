export interface ApiRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: any;
  ip?: string;
}

export interface ApiResponse {
  status(code: number): ApiResponse;
  json(body: any): void;
  setHeader(name: string, value: string | string[]): void;
}
