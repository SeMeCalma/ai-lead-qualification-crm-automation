function parseJsonCandidate(rawValue) {
  if (typeof rawValue !== 'string') {
    return { candidate: rawValue, parse_error: null };
  }

  try {
    return { candidate: JSON.parse(rawValue), parse_error: null };
  } catch {
    return { candidate: null, parse_error: 'invalid_json' };
  }
}

function inspectPlainObject(candidate) {
  if (
    candidate === null ||
    typeof candidate !== 'object' ||
    Array.isArray(candidate) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(candidate))
  ) {
    return 'expected_object';
  }

  const descriptors = Object.getOwnPropertyDescriptors(candidate);
  if (
    Object.values(descriptors).some(
      (descriptor) => descriptor.get !== undefined || descriptor.set !== undefined,
    )
  ) {
    return 'accessor_property_not_allowed';
  }

  return null;
}

module.exports = { inspectPlainObject, parseJsonCandidate };
