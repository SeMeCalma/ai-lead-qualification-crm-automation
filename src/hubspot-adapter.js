const {
  HubSpotClientError,
  createHubSpotClient,
  safeHubSpotDiagnosticFromError,
} = require('./hubspot-client');
const {
  HUBSPOT_PROPERTY_REQUIREMENTS,
  assertContactEmailPolicy,
  assertApprovedHubSpotEffect,
  mapEffectToHubSpot,
} = require('./hubspot-mapping');

const SUPPORTED_EFFECT_TYPES = new Set([
  'crm.lead.upsert',
  'crm.opportunity.upsert',
  'crm.follow_up.upsert',
]);

function safeFailure(code, retryable) {
  return {
    status: 'failed',
    retryable,
    internal_error_code: /^[a-z][a-z0-9_]{0,63}$/.test(code)
      ? code
      : 'hubspot_adapter_error',
  };
}

function propertyConfigurationIsValid(objectType, definitions) {
  if (!Array.isArray(definitions)) return false;
  const byName = new Map(
    definitions
      .filter((property) => property && typeof property.name === 'string')
      .map((property) => [property.name, property]),
  );
  return HUBSPOT_PROPERTY_REQUIREMENTS[objectType].every((required) => {
    const actual = byName.get(required.name);
    return (
      actual?.type === required.type &&
      (required.hasUniqueValue !== true || actual.hasUniqueValue === true)
    );
  });
}

function propertiesMatch(actual, desired) {
  return Object.entries(desired).every(
    ([name, value]) => actual?.[name] !== undefined && String(actual[name]) === value,
  );
}

function createHubSpotCrmAdapter({
  client,
  token,
  timeoutMs = 30000,
  fetchImpl,
  contactEmailPolicy = 'include',
  dealPipelineId,
  dealStageId,
  onDiagnostic,
} = {}) {
  if (onDiagnostic !== undefined && typeof onDiagnostic !== 'function') {
    throw new TypeError('HubSpot diagnostic observer must be a function');
  }
  const approvedContactEmailPolicy = assertContactEmailPolicy(contactEmailPolicy);
  const hubspotClient =
    client ?? createHubSpotClient({ token, timeoutMs, fetchImpl });
  const verifiedPropertySets = new Set();

  async function ensurePropertyConfiguration(objectType) {
    if (verifiedPropertySets.has(objectType)) return;
    const definitions = await hubspotClient.listProperties(objectType);
    if (!propertyConfigurationIsValid(objectType, definitions)) {
      throw new HubSpotClientError('hubspot_property_configuration_error', {
        retryable: false,
      });
    }
    verifiedPropertySets.add(objectType);
  }

  async function readContact(externalLeadId) {
    await ensurePropertyConfiguration('contacts');
    return hubspotClient.readByUniqueProperty(
      'contacts',
      'nexoflow_external_lead_id',
      externalLeadId,
      ['nexoflow_external_lead_id', 'nexoflow_submitted_at'],
    );
  }

  async function ensureAssociation(mapping, recordId, contact) {
    if (mapping.object_type === 'contacts') return;
    await hubspotClient.associateDefault(
      mapping.object_type,
      recordId,
      'contacts',
      contact.id,
    );
  }

  async function executeApprovedEffect(effect) {
    let contact = null;
    if (effect.effect_type !== 'crm.lead.upsert') {
      contact = await readContact(effect.payload.external_lead_id);
      if (contact === null) {
        return safeFailure('hubspot_dependency_missing', true);
      }
    }

    let mapping;
    try {
      mapping = mapEffectToHubSpot(effect, {
        contact,
        contactEmailPolicy: approvedContactEmailPolicy,
        dealPipelineId,
        dealStageId,
      });
    } catch {
      return safeFailure('hubspot_mapping_error', false);
    }
    await ensurePropertyConfiguration(mapping.object_type);
    const propertyNames = Object.keys(mapping.properties);
    let existing = await hubspotClient.readByUniqueProperty(
      mapping.object_type,
      mapping.identity.property,
      mapping.identity.value,
      propertyNames,
    );
    let record = existing;

    if (!existing || !propertiesMatch(existing.properties, mapping.properties)) {
      try {
        record = await hubspotClient.batchUpsert(
          mapping.object_type,
          mapping.identity.property,
          mapping.identity.value,
          mapping.properties,
        );
      } catch (error) {
        if (
          error instanceof HubSpotClientError &&
          error.internal_error_code === 'hubspot_conflict'
        ) {
          existing = await hubspotClient.readByUniqueProperty(
            mapping.object_type,
            mapping.identity.property,
            mapping.identity.value,
            propertyNames,
          );
          if (existing && propertiesMatch(existing.properties, mapping.properties)) {
            record = existing;
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
    }

    await ensureAssociation(mapping, record.id, contact);
    return {
      status: 'succeeded',
      external_reference: `hubspot:${mapping.object_type}:${record.id}`,
    };
  }

  return Object.freeze({
    async execute(effect) {
      if (!SUPPORTED_EFFECT_TYPES.has(effect?.effect_type)) {
        return safeFailure('unsupported_effect_type', false);
      }
      try {
        assertApprovedHubSpotEffect(effect);
        return await executeApprovedEffect(effect);
      } catch (error) {
        if (error instanceof TypeError) {
          return safeFailure('hubspot_mapping_error', false);
        }
        if (error instanceof HubSpotClientError) {
          if (onDiagnostic) {
            try {
              onDiagnostic(safeHubSpotDiagnosticFromError(error));
            } catch {
              // Diagnostics must never change the commercial failure path.
            }
          }
          return safeFailure(error.internal_error_code, error.retryable);
        }
        return safeFailure('hubspot_adapter_error', false);
      }
    },
  });
}

module.exports = { createHubSpotCrmAdapter };
