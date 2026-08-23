const SAFE_ACCOUNT_ID = /^[A-Za-z0-9._-]{1,100}$/;
const SAFE_PORTAL_ID = /^[1-9][0-9]{0,15}$/;

function specified(value) {
  return typeof value === 'string' && value !== '' && value !== 'NO_ESPECIFICADO';
}

function readHubSpotConfiguration(
  env = process.env,
  { requireDealConfiguration = false } = {},
) {
  const token = env.HUBSPOT_PRIVATE_APP_TOKEN;
  const timeoutMs = Number(env.HUBSPOT_TIMEOUT_MS ?? 30000);
  const writesAuthorized = env.HUBSPOT_ALLOW_REAL_WRITES === 'true';
  const rawExpectedPortalId = env.HUBSPOT_EXPECTED_PORTAL_ID;
  const expectedPortalId = Number(rawExpectedPortalId);
  const rawPipeline = env.HUBSPOT_DEAL_PIPELINE;
  const rawStage = env.HUBSPOT_DEAL_STAGE;
  const hasPipeline = specified(rawPipeline);
  const hasStage = specified(rawStage);

  if (
    !specified(token) ||
    token.length > 4096 ||
    /\s/.test(token) ||
    !writesAuthorized ||
    typeof rawExpectedPortalId !== 'string' ||
    !SAFE_PORTAL_ID.test(rawExpectedPortalId) ||
    !Number.isSafeInteger(expectedPortalId) ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 120000 ||
    typeof requireDealConfiguration !== 'boolean' ||
    hasPipeline !== hasStage ||
    (requireDealConfiguration && (!hasPipeline || !hasStage)) ||
    (hasPipeline &&
      (!SAFE_ACCOUNT_ID.test(rawPipeline) || !SAFE_ACCOUNT_ID.test(rawStage)))
  ) {
    throw new TypeError('HubSpot configuration is incomplete or unsafe');
  }

  const configuration = {
    timeoutMs,
    expectedPortalId,
    dealPipelineId: hasPipeline ? rawPipeline : undefined,
    dealStageId: hasStage ? rawStage : undefined,
    safe_summary: Object.freeze({
      real_writes_authorized: true,
      timeout_ms: timeoutMs,
      deal_configuration_available: hasPipeline && hasStage,
      expected_portal_id: expectedPortalId,
    }),
  };
  Object.defineProperty(configuration, 'token', {
    value: token,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return Object.freeze(configuration);
}

function assertSyntheticHubSpotLead(lead) {
  let websiteHost;
  try {
    websiteHost = new URL(lead?.website).hostname.toLowerCase();
  } catch {
    throw new TypeError('HubSpot integration requires a synthetic .example lead');
  }
  const emailDomain =
    typeof lead?.email === 'string'
      ? lead.email.toLowerCase().split('@').at(-1)
      : null;
  if (
    !emailDomain?.endsWith('.example') ||
    !websiteHost.endsWith('.example')
  ) {
    throw new TypeError('HubSpot integration requires a synthetic .example lead');
  }
}

module.exports = { assertSyntheticHubSpotLead, readHubSpotConfiguration };
