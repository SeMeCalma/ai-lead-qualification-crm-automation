const HUBSPOT_ORIGIN = 'https://api.hubapi.com';
const HUBSPOT_API_VERSION = '2026-03';
const ALLOWED_OBJECT_TYPES = new Set(['contacts', 'deals', 'tasks']);
const SAFE_PROPERTY = /^[a-z][a-z0-9_]{0,99}$/;
const SAFE_RECORD_ID = /^[0-9]{1,32}$/;
const SAFE_PIPELINE_ID = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_RESPONSE_BYTES = 1048576;
const MAX_ERROR_RESPONSE_BYTES = 16384;
const MAX_PROVIDER_ERRORS = 8;
const MAX_REQUEST_BYTES = 32768;
const SAFE_PROVIDER_CATEGORIES = new Set(['VALIDATION_ERROR']);
const SAFE_PROVIDER_ERROR_CODES = new Set([
  'INVALID_INTEGER',
  'PROPERTY_DOESNT_EXIST',
]);
const SAFE_PROVIDER_ERROR_SHAPES = new Set([
  'category_only',
  'standard_error',
  'nested_batch_error',
]);
const SAFE_PROVIDER_CODE_STATUSES = new Set([
  'absent',
  'allowlisted',
  'unrecognized',
]);
const SAFE_PROVIDER_PROPERTY_STATUSES = new Set([
  'absent',
  'allowlisted',
  'rejected',
]);
const SAFE_INTERNAL_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

const HTTP_FAILURES = Object.freeze({
  400: ['hubspot_bad_request', false],
  401: ['hubspot_authentication_error', false],
  403: ['hubspot_permission_error', false],
  404: ['hubspot_not_found', false],
  409: ['hubspot_conflict', true],
  429: ['hubspot_rate_limit_error', true],
});

class HubSpotClientError extends Error {
  constructor(
    internalErrorCode,
    {
      provider_http_status = null,
      provider_category = null,
      provider_error_code = null,
      provider_property_name = null,
      provider_error_shape = null,
      provider_error_code_status = 'absent',
      provider_property_name_status = 'absent',
      retryable = false,
    } = {},
  ) {
    super('HubSpot request failed');
    this.name = 'HubSpotClientError';
    this.internal_error_code = SAFE_INTERNAL_ERROR_CODE.test(internalErrorCode)
      ? internalErrorCode
      : 'hubspot_http_error';
    this.provider_http_status =
      Number.isInteger(provider_http_status) &&
      provider_http_status >= 100 &&
      provider_http_status <= 599
        ? provider_http_status
        : null;
    this.provider_category = SAFE_PROVIDER_CATEGORIES.has(provider_category)
      ? provider_category
      : null;
    this.provider_error_code = SAFE_PROVIDER_ERROR_CODES.has(provider_error_code)
      ? provider_error_code
      : null;
    this.provider_property_name =
      typeof provider_property_name === 'string' &&
      SAFE_PROPERTY.test(provider_property_name)
        ? provider_property_name
        : null;
    this.provider_error_shape = SAFE_PROVIDER_ERROR_SHAPES.has(
      provider_error_shape,
    )
      ? provider_error_shape
      : null;
    this.provider_error_code_status =
      this.provider_error_code !== null
        ? 'allowlisted'
        : SAFE_PROVIDER_CODE_STATUSES.has(provider_error_code_status)
          ? provider_error_code_status
          : 'absent';
    this.provider_property_name_status =
      this.provider_property_name !== null
        ? 'allowlisted'
        : SAFE_PROVIDER_PROPERTY_STATUSES.has(provider_property_name_status)
          ? provider_property_name_status
          : 'absent';
    this.retryable = retryable === true;
  }
}

function clientError(code, options) {
  return new HubSpotClientError(code, options);
}

function assertObjectType(objectType) {
  if (!ALLOWED_OBJECT_TYPES.has(objectType)) {
    throw clientError('hubspot_request_construction_error');
  }
}

function assertPropertyName(property) {
  if (!SAFE_PROPERTY.test(property)) {
    throw clientError('hubspot_request_construction_error');
  }
}

function assertRecordId(id) {
  if (typeof id !== 'string' || !SAFE_RECORD_ID.test(id)) {
    throw clientError('hubspot_invalid_response', { retryable: true });
  }
}

function emptyProviderDiagnostic() {
  return {
    provider_category: null,
    provider_error_code: null,
    provider_property_name: null,
    provider_error_shape: null,
    provider_error_code_status: 'absent',
    provider_property_name_status: 'absent',
  };
}

function knownPropertySet(knownPropertyNames) {
  if (knownPropertyNames === undefined) return null;
  try {
    const safeNames = new Set();
    for (const name of knownPropertyNames) {
      if (typeof name === 'string' && SAFE_PROPERTY.test(name)) safeNames.add(name);
    }
    return safeNames;
  } catch {
    return new Set();
  }
}

function sanitizeHubSpotErrorPayload(payload, knownPropertyNames) {
  const sanitized = emptyProviderDiagnostic();
  try {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return sanitized;
    }
    if (SAFE_PROVIDER_CATEGORIES.has(payload.category)) {
      sanitized.provider_category = payload.category;
    }
    if (!Array.isArray(payload.errors)) {
      if (sanitized.provider_category !== null) {
        sanitized.provider_error_shape = 'category_only';
      }
      return sanitized;
    }

    const knownProperties = knownPropertySet(knownPropertyNames);
    const candidates = [];
    const outerCount = Math.min(payload.errors.length, MAX_PROVIDER_ERRORS);
    for (let outerIndex = 0; outerIndex < outerCount; outerIndex += 1) {
      const outerError = payload.errors[outerIndex];
      if (
        outerError === null ||
        typeof outerError !== 'object' ||
        Array.isArray(outerError)
      ) {
        continue;
      }
      if (
        sanitized.provider_category === null &&
        SAFE_PROVIDER_CATEGORIES.has(outerError.category)
      ) {
        sanitized.provider_category = outerError.category;
      }
      if (Array.isArray(outerError.errors)) {
        if (sanitized.provider_error_shape === null) {
          sanitized.provider_error_shape = 'nested_batch_error';
        }
        const nestedCount = Math.min(
          outerError.errors.length,
          MAX_PROVIDER_ERRORS - candidates.length,
        );
        for (let nestedIndex = 0; nestedIndex < nestedCount; nestedIndex += 1) {
          candidates.push({
            value: outerError.errors[nestedIndex],
            shape: 'nested_batch_error',
          });
        }
      } else {
        if (sanitized.provider_error_shape === null) {
          sanitized.provider_error_shape = 'standard_error';
        }
        candidates.push({ value: outerError, shape: 'standard_error' });
      }
      if (candidates.length >= MAX_PROVIDER_ERRORS) break;
    }

    let sawUnknownCode = false;
    for (const candidate of candidates) {
      const providerError = candidate.value;
      if (
        providerError === null ||
        typeof providerError !== 'object' ||
        Array.isArray(providerError)
      ) {
        continue;
      }

      const propertyNames = providerError.context?.propertyName;
      if (propertyNames !== undefined) {
        if (
          Array.isArray(propertyNames) &&
          propertyNames.length === 1 &&
          typeof propertyNames[0] === 'string' &&
          SAFE_PROPERTY.test(propertyNames[0]) &&
          (knownProperties === null || knownProperties.has(propertyNames[0]))
        ) {
          if (sanitized.provider_property_name === null) {
            sanitized.provider_property_name = propertyNames[0];
            sanitized.provider_property_name_status = 'allowlisted';
          }
        } else if (sanitized.provider_property_name_status === 'absent') {
          sanitized.provider_property_name_status = 'rejected';
        }
      }

      if (SAFE_PROVIDER_ERROR_CODES.has(providerError.code)) {
        sanitized.provider_error_code = providerError.code;
        sanitized.provider_error_code_status = 'allowlisted';
        sanitized.provider_error_shape = candidate.shape;
        break;
      }
      if (typeof providerError.code === 'string') sawUnknownCode = true;
    }
    if (
      sanitized.provider_error_code === null &&
      sawUnknownCode
    ) {
      sanitized.provider_error_code_status = 'unrecognized';
    }
    if (
      candidates.length === 0 &&
      sanitized.provider_category !== null &&
      sanitized.provider_error_shape === null
    ) {
      sanitized.provider_error_shape = 'category_only';
    }
    return sanitized;
  } catch {
    return emptyProviderDiagnostic();
  }
}

function safeHubSpotDiagnosticFromError(error) {
  const internalErrorCode =
    typeof error?.internal_error_code === 'string' &&
    SAFE_INTERNAL_ERROR_CODE.test(error.internal_error_code)
      ? error.internal_error_code
      : 'hubspot_http_error';
  return Object.freeze({
    provider_http_status:
      Number.isInteger(error?.provider_http_status) &&
      error.provider_http_status >= 100 &&
      error.provider_http_status <= 599
        ? error.provider_http_status
        : null,
    provider_category: SAFE_PROVIDER_CATEGORIES.has(error?.provider_category)
      ? error.provider_category
      : null,
    provider_error_code: SAFE_PROVIDER_ERROR_CODES.has(error?.provider_error_code)
      ? error.provider_error_code
      : null,
    provider_property_name:
      typeof error?.provider_property_name === 'string' &&
      SAFE_PROPERTY.test(error.provider_property_name)
        ? error.provider_property_name
        : null,
    provider_error_shape: SAFE_PROVIDER_ERROR_SHAPES.has(
      error?.provider_error_shape,
    )
      ? error.provider_error_shape
      : null,
    provider_error_code_status: SAFE_PROVIDER_ERROR_CODES.has(
      error?.provider_error_code,
    )
      ? 'allowlisted'
      : SAFE_PROVIDER_CODE_STATUSES.has(error?.provider_error_code_status)
        ? error.provider_error_code_status
        : 'absent',
    provider_property_name_status:
      typeof error?.provider_property_name === 'string' &&
      SAFE_PROPERTY.test(error.provider_property_name)
        ? 'allowlisted'
        : SAFE_PROVIDER_PROPERTY_STATUSES.has(
              error?.provider_property_name_status,
            )
          ? error.provider_property_name_status
          : 'absent',
    internal_error_code: internalErrorCode,
    retryable: error?.retryable === true,
  });
}

async function readBoundedErrorBody(response) {
  try {
    const declaredLength = Number(response.headers?.get?.('content-length'));
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > MAX_ERROR_RESPONSE_BYTES
    ) {
      await response.body?.cancel?.().catch?.(() => {});
      return null;
    }
    if (typeof response.body?.getReader !== 'function') return null;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let byteCount = 0;
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        await reader.cancel().catch(() => {});
        return null;
      }
      byteCount += value.byteLength;
      if (byteCount > MAX_ERROR_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch {
    return null;
  }
}

async function diagnosticForErrorResponse(response, knownPropertyNames) {
  const text = await readBoundedErrorBody(response);
  if (text === null || text === '') return emptyProviderDiagnostic();
  try {
    return sanitizeHubSpotErrorPayload(JSON.parse(text), knownPropertyNames);
  } catch {
    return emptyProviderDiagnostic();
  }
}

function errorForStatus(status, diagnostic = emptyProviderDiagnostic()) {
  const mapped = HTTP_FAILURES[status];
  if (mapped) {
    return clientError(mapped[0], {
      provider_http_status: status,
      ...diagnostic,
      retryable: mapped[1],
    });
  }
  if (status >= 500) {
    return clientError('hubspot_server_error', {
      provider_http_status: status,
      ...diagnostic,
      retryable: true,
    });
  }
  return clientError('hubspot_http_error', {
    provider_http_status: status,
    ...diagnostic,
    retryable: false,
  });
}

function createHubSpotClient({
  token,
  timeoutMs = 30000,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (
    typeof token !== 'string' ||
    token.trim() === '' ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 120000 ||
    typeof fetchImpl !== 'function'
  ) {
    throw new TypeError('HubSpot client configuration is invalid');
  }

  async function request(
    path,
    {
      method = 'GET',
      body,
      allowNotFound = false,
      expectJson = true,
      diagnosticPropertyNames,
    } = {},
  ) {
    const serializedBody = body === undefined ? undefined : JSON.stringify(body);
    if (
      serializedBody !== undefined &&
      Buffer.byteLength(serializedBody, 'utf8') > MAX_REQUEST_BYTES
    ) {
      throw clientError('hubspot_request_too_large');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    timeout.unref?.();
    try {
      const response = await fetchImpl(`${HUBSPOT_ORIGIN}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(serializedBody === undefined
            ? {}
            : { 'Content-Type': 'application/json' }),
        },
        body: serializedBody,
        redirect: 'error',
        signal: controller.signal,
      });
      if (allowNotFound && response.status === 404) return null;
      if (!response.ok) {
        const diagnostic = await diagnosticForErrorResponse(
          response,
          diagnosticPropertyNames,
        );
        throw errorForStatus(response.status, diagnostic);
      }
      if (!expectJson) return null;

      const declaredLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
        throw clientError('hubspot_response_too_large', { retryable: true });
      }
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
        throw clientError('hubspot_response_too_large', { retryable: true });
      }
      if (text === '') {
        throw clientError('hubspot_empty_response', { retryable: true });
      }
      try {
        return JSON.parse(text);
      } catch {
        throw clientError('hubspot_invalid_json', { retryable: true });
      }
    } catch (error) {
      if (error instanceof HubSpotClientError) throw error;
      throw clientError(
        controller.signal.aborted ? 'hubspot_timeout' : 'hubspot_transport_error',
        { retryable: true },
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  async function listProperties(objectType) {
    assertObjectType(objectType);
    const response = await request(
      `/crm/properties/${HUBSPOT_API_VERSION}/${objectType}`,
    );
    if (!Array.isArray(response?.results)) {
      throw clientError('hubspot_invalid_response', { retryable: true });
    }
    return response.results;
  }

  async function getAccountDetails() {
    const response = await request(
      `/account-info/${HUBSPOT_API_VERSION}/details`,
    );
    if (
      !Number.isSafeInteger(response?.portalId) ||
      response.portalId <= 0
    ) {
      throw clientError('hubspot_invalid_account_details');
    }
    return Object.freeze({ portalId: response.portalId });
  }

  async function listDealPipelines() {
    const response = await request('/crm/v3/pipelines/deals');
    if (!Array.isArray(response?.results)) {
      throw clientError('hubspot_invalid_response', { retryable: true });
    }
    const pipelines = [];
    for (const pipeline of response.results) {
      if (
        pipeline === null ||
        typeof pipeline !== 'object' ||
        !SAFE_PIPELINE_ID.test(pipeline.id ?? '') ||
        typeof pipeline.archived !== 'boolean' ||
        !Array.isArray(pipeline.stages)
      ) {
        throw clientError('hubspot_invalid_response', { retryable: true });
      }
      const stages = [];
      for (const stage of pipeline.stages) {
        if (
          stage === null ||
          typeof stage !== 'object' ||
          !SAFE_PIPELINE_ID.test(stage.id ?? '') ||
          typeof stage.archived !== 'boolean'
        ) {
          throw clientError('hubspot_invalid_response', { retryable: true });
        }
        stages.push(Object.freeze({ id: stage.id, archived: stage.archived }));
      }
      pipelines.push(
        Object.freeze({
          id: pipeline.id,
          archived: pipeline.archived,
          stages: Object.freeze(stages),
        }),
      );
    }
    return Object.freeze(pipelines);
  }

  async function readByUniqueProperty(
    objectType,
    identityProperty,
    identityValue,
    properties = [],
  ) {
    assertObjectType(objectType);
    assertPropertyName(identityProperty);
    for (const property of properties) assertPropertyName(property);
    if (typeof identityValue !== 'string' || identityValue === '') {
      throw clientError('hubspot_request_construction_error');
    }
    const query = new URLSearchParams({ idProperty: identityProperty });
    if (properties.length > 0) query.set('properties', properties.join(','));
    const response = await request(
      `/crm/objects/${HUBSPOT_API_VERSION}/${objectType}/${encodeURIComponent(identityValue)}?${query}`,
      { allowNotFound: true },
    );
    if (response === null) return null;
    assertRecordId(response?.id);
    if (response.properties === null || typeof response.properties !== 'object') {
      throw clientError('hubspot_invalid_response', { retryable: true });
    }
    return { id: response.id, properties: response.properties };
  }

  async function batchUpsert(
    objectType,
    identityProperty,
    identityValue,
    properties,
  ) {
    assertObjectType(objectType);
    assertPropertyName(identityProperty);
    if (
      typeof identityValue !== 'string' ||
      identityValue === '' ||
      properties === null ||
      typeof properties !== 'object' ||
      Array.isArray(properties)
    ) {
      throw clientError('hubspot_request_construction_error');
    }
    const transportProperties = { ...properties };
    if (Object.hasOwn(transportProperties, identityProperty)) {
      if (transportProperties[identityProperty] !== identityValue) {
        throw clientError('hubspot_identity_mismatch');
      }
      delete transportProperties[identityProperty];
    }
    const response = await request(
      `/crm/objects/${HUBSPOT_API_VERSION}/${objectType}/batch/upsert`,
      {
        method: 'POST',
        diagnosticPropertyNames: [
          identityProperty,
          ...Object.keys(transportProperties),
        ],
        body: {
          inputs: [
            {
              id: identityValue,
              idProperty: identityProperty,
              properties: transportProperties,
            },
          ],
        },
      },
    );
    if (!Array.isArray(response?.results) || response.results.length !== 1) {
      throw clientError('hubspot_invalid_response', { retryable: true });
    }
    const record = response.results[0];
    assertRecordId(record?.id);
    return { id: record.id, properties: record.properties ?? {} };
  }

  async function associateDefault(fromObjectType, fromId, toObjectType, toId) {
    assertObjectType(fromObjectType);
    assertObjectType(toObjectType);
    assertRecordId(fromId);
    assertRecordId(toId);
    await request(
      `/crm/objects/${HUBSPOT_API_VERSION}/${fromObjectType}/${fromId}/associations/default/${toObjectType}/${toId}`,
      { method: 'PUT', expectJson: false },
    );
  }

  return Object.freeze({
    associateDefault,
    batchUpsert,
    getAccountDetails,
    listDealPipelines,
    listProperties,
    readByUniqueProperty,
  });
}

module.exports = {
  HubSpotClientError,
  createHubSpotClient,
  safeHubSpotDiagnosticFromError,
  sanitizeHubSpotErrorPayload,
};
