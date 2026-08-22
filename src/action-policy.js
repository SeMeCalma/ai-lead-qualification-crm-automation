const { createHash } = require('node:crypto');

const PLAN_VERSION = '1';
const EFFECT_IDENTITY_VERSION = '1';

const EFFECT_CATALOG = Object.freeze({
  'crm.lead.upsert': Object.freeze({ operation: 'upsert' }),
  'crm.opportunity.upsert': Object.freeze({ operation: 'upsert' }),
  'crm.follow_up.upsert': Object.freeze({ operation: 'upsert' }),
  'sales.hot_alert.create_once': Object.freeze({ operation: 'create_once' }),
});

function policyEffect(effectType, dependsOn = [], options = {}) {
  return Object.freeze({
    effect_type: effectType,
    depends_on: Object.freeze([...dependsOn]),
    ...options,
  });
}

const ACTION_POLICY_V1 = Object.freeze({
  hot: Object.freeze([
    policyEffect('crm.lead.upsert'),
    policyEffect('crm.opportunity.upsert', ['crm.lead.upsert']),
    policyEffect('crm.follow_up.upsert', [
      'crm.lead.upsert',
      'crm.opportunity.upsert',
    ], { priority: 'urgent' }),
    policyEffect('sales.hot_alert.create_once', [
      'crm.lead.upsert',
      'crm.opportunity.upsert',
      'crm.follow_up.upsert',
    ]),
  ]),
  warm: Object.freeze([
    policyEffect('crm.lead.upsert'),
    policyEffect('crm.follow_up.upsert', ['crm.lead.upsert'], {
      priority: 'normal',
    }),
  ]),
  cold: Object.freeze([policyEffect('crm.lead.upsert')]),
});

function createEffectKey(
  externalLeadId,
  effectType,
  effectIdentityVersion = EFFECT_IDENTITY_VERSION,
) {
  if (
    typeof externalLeadId !== 'string' ||
    externalLeadId.trim() === '' ||
    !Object.hasOwn(EFFECT_CATALOG, effectType) ||
    effectIdentityVersion !== EFFECT_IDENTITY_VERSION
  ) {
    throw new TypeError('effect identity requires approved version, lead ID, and type');
  }

  const identity = JSON.stringify([
    effectIdentityVersion,
    externalLeadId,
    effectType,
  ]);
  const digest = createHash('sha256').update(identity, 'utf8').digest('hex');
  return `effect:v${effectIdentityVersion}:${digest}`;
}

module.exports = {
  ACTION_POLICY_V1,
  EFFECT_CATALOG,
  EFFECT_IDENTITY_VERSION,
  PLAN_VERSION,
  createEffectKey,
};
