// Apex debug log event vocabulary.
// These constants drive the parser's frame push/pop logic and metric tagging.
// Keeping them isolated makes it trivial to extend coverage later.

// Events that OPEN a frame (push onto the call stack).
const OPEN_EVENTS = new Set([
  'CODE_UNIT_STARTED',
  'METHOD_ENTRY',
  'SYSTEM_METHOD_ENTRY',
  'CONSTRUCTOR_ENTRY',
  'SOQL_EXECUTE_BEGIN',
  'SOSL_EXECUTE_BEGIN',
  'DML_BEGIN',
  'CALLOUT_REQUEST',
  'FLOW_START_INTERVIEWS_BEGIN',
  'FLOW_ELEMENT_BEGIN',
  'VF_APEX_CALL_START',
  'VALIDATION_RULE',
  'WF_RULE_EVAL_BEGIN',
  'DUPLICATE_DETECTION_BEGIN',
  'NAMED_CREDENTIAL_REQUEST',
]);

// Events that CLOSE the matching open frame (pop the call stack).
const CLOSE_EVENTS = new Set([
  'CODE_UNIT_FINISHED',
  'METHOD_EXIT',
  'SYSTEM_METHOD_EXIT',
  'CONSTRUCTOR_EXIT',
  'SOQL_EXECUTE_END',
  'SOSL_EXECUTE_END',
  'DML_END',
  'CALLOUT_RESPONSE',
  'FLOW_START_INTERVIEWS_END',
  'FLOW_ELEMENT_END',
  'VF_APEX_CALL_END',
  'WF_RULE_EVAL_END',
  'DUPLICATE_DETECTION_END',
  'NAMED_CREDENTIAL_RESPONSE',
]);

// Map each close event back to the open event it terminates.
// Used to resolve mismatched/interleaved frames defensively.
const CLOSE_TO_OPEN = {
  CODE_UNIT_FINISHED: 'CODE_UNIT_STARTED',
  METHOD_EXIT: 'METHOD_ENTRY',
  SYSTEM_METHOD_EXIT: 'SYSTEM_METHOD_ENTRY',
  CONSTRUCTOR_EXIT: 'CONSTRUCTOR_ENTRY',
  SOQL_EXECUTE_END: 'SOQL_EXECUTE_BEGIN',
  SOSL_EXECUTE_END: 'SOSL_EXECUTE_BEGIN',
  DML_END: 'DML_BEGIN',
  CALLOUT_RESPONSE: 'CALLOUT_REQUEST',
  FLOW_START_INTERVIEWS_END: 'FLOW_START_INTERVIEWS_BEGIN',
  FLOW_ELEMENT_END: 'FLOW_ELEMENT_BEGIN',
  VF_APEX_CALL_END: 'VF_APEX_CALL_START',
  WF_RULE_EVAL_END: 'WF_RULE_EVAL_BEGIN',
  DUPLICATE_DETECTION_END: 'DUPLICATE_DETECTION_END',
  NAMED_CREDENTIAL_RESPONSE: 'NAMED_CREDENTIAL_REQUEST',
};

// Logical node "kind" used by the UI for icons/colors and metric rollups.
const KIND = {
  CODE_UNIT: 'code_unit',
  METHOD: 'method',
  SOQL: 'soql',
  SOSL: 'sosl',
  DML: 'dml',
  CALLOUT: 'callout',
  FLOW: 'flow',
  LOOP: 'loop',
  DEBUG: 'debug',
  EXCEPTION: 'exception',
  ROOT: 'root',
  OTHER: 'other',
};

function kindForOpenEvent(ev) {
  switch (ev) {
    case 'CODE_UNIT_STARTED':
      return KIND.CODE_UNIT;
    case 'METHOD_ENTRY':
    case 'SYSTEM_METHOD_ENTRY':
    case 'CONSTRUCTOR_ENTRY':
      return KIND.METHOD;
    case 'SOQL_EXECUTE_BEGIN':
      return KIND.SOQL;
    case 'SOSL_EXECUTE_BEGIN':
      return KIND.SOSL;
    case 'DML_BEGIN':
      return KIND.DML;
    case 'CALLOUT_REQUEST':
    case 'NAMED_CREDENTIAL_REQUEST':
      return KIND.CALLOUT;
    case 'FLOW_START_INTERVIEWS_BEGIN':
    case 'FLOW_ELEMENT_BEGIN':
      return KIND.FLOW;
    default:
      return KIND.OTHER;
  }
}

module.exports = { OPEN_EVENTS, CLOSE_EVENTS, CLOSE_TO_OPEN, KIND, kindForOpenEvent };
