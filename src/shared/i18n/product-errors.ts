import { message, messageDefinitions, type MessageParameters, type MessageRef } from './messages.js';
import { productErrorZhCN } from './product-error-copy.js';

export const productErrorKeys = {
  weather_map_locale_invalid: 'productError.weatherMapLocaleInvalid',
  weather_map_monitor_missing: 'productError.weatherMapMonitorMissing',
  weather_map_arguments_invalid: 'productError.weatherMapArgumentsInvalid',
  weather_map_area_unknown: 'productError.weatherMapAreaUnknown',
  weather_map_observation_stale: 'productError.weatherMapObservationStale',
  weather_map_no_data: 'productError.weatherMapNoData',
  weather_map_locator_missing: 'productError.weatherMapLocatorMissing',
  weather_map_token_missing: 'productError.weatherMapTokenMissing',
  weather_map_cache_missing: 'productError.weatherMapCacheMissing',
  weather_map_render_failed: 'productError.weatherMapRenderFailed',

  course_not_found: 'productError.courseNotFound',
  course_section_not_found: 'productError.courseSectionNotFound',
  course_read_failed: 'productError.courseReadFailed',
  course_record_read_failed: 'productError.courseRecordReadFailed',
  course_learner_scope_ambiguous: 'productError.courseLearnerScopeAmbiguous',
  handbook_not_found: 'productError.handbookNotFound',
  handbook_read_failed: 'productError.handbookReadFailed',
  handbook_base_invalid: 'productError.handbookBaseInvalid',
  handbook_history_missing: 'productError.handbookHistoryMissing',
  handbook_base_not_in_history: 'productError.handbookBaseNotInHistory',
  handbook_base_document_missing: 'productError.handbookBaseDocumentMissing',
  handbook_figure_mapping_invalid: 'productError.handbookFigureMappingInvalid',

  tools_source_read_failed: 'productError.toolsSourceReadFailed',
  tools_wordbank_read_failed: 'productError.toolsWordbankReadFailed',
  tools_viewpoints_read_failed: 'productError.toolsViewpointsReadFailed',
  tools_widgets_read_failed: 'productError.toolsWidgetsReadFailed',
  tools_widget_delete_failed: 'productError.toolsWidgetDeleteFailed',
  tools_widget_not_found: 'productError.toolsWidgetNotFound',
  tools_viewpoints_duplicate: 'productError.toolsViewpointsDuplicate',
  tools_viewpoints_stalled: 'productError.toolsViewpointsStalled',
  tools_viewpoints_empty_page: 'productError.toolsViewpointsEmptyPage',
  tools_viewpoints_incomplete: 'productError.toolsViewpointsIncomplete',
  development_report_write_failed: 'productError.developmentReportWriteFailed',
  development_report_archive_failed: 'productError.developmentReportArchiveFailed',
  development_report_archive_invalid_json: 'productError.developmentReportArchiveInvalidJson',
  development_report_archive_missing_source_id: 'productError.developmentReportArchiveMissingSourceId',
  development_list_read_failed: 'productError.developmentListReadFailed',
  development_item_read_failed: 'productError.developmentItemReadFailed',
  development_item_not_found: 'productError.developmentItemNotFound',
  development_source_not_found: 'productError.developmentSourceNotFound',
  development_source_not_local: 'productError.developmentSourceNotLocal',
  development_source_archived: 'productError.developmentSourceArchived',
  development_source_read_failed: 'productError.developmentSourceReadFailed',
  governance_delivery_unavailable: 'productError.governanceDeliveryUnavailable',
  governance_approval_failed: 'productError.governanceApprovalFailed',
  governance_payload_malformed: 'productError.governancePayloadMalformed',
  governance_curate_revoked: 'productError.governanceCurateRevoked',
  governance_admin_required: 'productError.governanceAdminRequired',

  nmem_audit_read_failed: 'productError.nmemAuditReadFailed',
  nmem_audit_not_found: 'productError.nmemAuditNotFound',
  governance_case_not_found: 'productError.governanceCaseNotFound',
  only_rejected_case_can_be_reopened: 'productError.governanceReopenRejectedOnly',
  source_review_session_not_found: 'productError.governanceSourceSessionMissing',
  nmem_governance_reopen_unknown: 'productError.governanceReopenUnknown',

  session_read_failed: 'productError.sessionReadFailed',
  session_conversation_read_failed: 'productError.sessionConversationReadFailed',
  session_trace_read_failed: 'productError.sessionTraceReadFailed',
  session_claude_trace_unreadable: 'productError.sessionClaudeTraceUnreadable',
  session_logs_read_failed: 'productError.sessionLogsReadFailed',
  session_query_invalid: 'productError.sessionQueryInvalid',
  usage_granularity_invalid: 'productError.usageGranularityInvalid',
  usage_group_by_invalid: 'productError.usageGroupByInvalid',
  usage_from_invalid: 'productError.usageFromInvalid',
  usage_to_invalid: 'productError.usageToInvalid',
  usage_range_invalid: 'productError.usageRangeInvalid',
  usage_summary_read_failed: 'productError.usageSummaryReadFailed',
  usage_series_read_failed: 'productError.usageSeriesReadFailed',
  overview_activity_read_failed: 'productError.overviewActivityReadFailed',
  overview_groups_read_failed: 'productError.overviewGroupsReadFailed',
  overview_now_read_failed: 'productError.overviewNowReadFailed',
  overview_sessions_read_failed: 'productError.overviewSessionsReadFailed',
  overview_issues_read_failed: 'productError.overviewIssuesReadFailed',
  chronicle_invalid_input: 'productError.chronicleInvalidInput',
  chronicle_not_found: 'productError.chronicleNotFound',
  chronicle_unknown_op: 'productError.chronicleUnknownOp',
  chronicle_read_timeout: 'productError.chronicleReadTimeout',
  chronicle_read_failed: 'productError.chronicleReadFailed',
  chronicle_search_required: 'productError.chronicleSearchRequired',
  chronicle_chat_empty_text: 'productError.chronicleChatEmptyText',
  chronicle_chat_unavailable: 'productError.chronicleChatUnavailable',
  chronicle_chat_read_failed: 'productError.chronicleChatReadFailed',
  chronicle_chat_send_failed: 'productError.chronicleChatSendFailed',
  chronicle_chat_list_failed: 'productError.chronicleChatListFailed',
  chronicle_chat_create_failed: 'productError.chronicleChatCreateFailed',
  nmem_authentication: 'productError.nmemAuthentication',
  nmem_http: 'productError.nmemHttp',
  nmem_timeout: 'productError.nmemTimeout',
  nmem_unavailable: 'productError.nmemUnavailable',
  nmem_invalid_json: 'productError.nmemInvalidJson',
  nmem_malformed_memory: 'productError.nmemMalformedMemory',
  nmem_query_required: 'productError.nmemQueryRequired',
  nmem_policy_scope_type: 'productError.nmemPolicyScopeType',
  nmem_policy_scope_required: 'productError.nmemPolicyScopeRequired',
  nmem_policy_capability: 'productError.nmemPolicyCapability',
  nmem_policy_working_memory: 'productError.nmemPolicyWorkingMemory',
  nmem_policy_export: 'productError.nmemPolicyExport',
  nmem_policy_no_fields: 'productError.nmemPolicyNoFields',
  nmem_policy_storage: 'productError.nmemPolicyStorage',
  nmem_policy_read_failed: 'productError.nmemPolicyReadFailed',
  nmem_policy_save_failed: 'productError.nmemPolicySaveFailed',
  auth_host_not_allowed: 'productError.authHostNotAllowed',
  auth_origin_not_allowed: 'productError.authOriginNotAllowed',
  auth_loopback_token_invalid: 'productError.authLoopbackTokenInvalid',
  auth_session_check_failed: 'productError.authSessionCheckFailed',
  auth_invalid_session_response: 'productError.authInvalidSessionResponse',
  auth_unauthenticated: 'productError.authUnauthenticated',
  auth_reauth_required: 'productError.authReauthRequired',
  auth_logout_failed: 'productError.authLogoutFailed',
  passkey_not_configured: 'productError.passkeyNotConfigured',
  passkey_rate_limited: 'productError.passkeyRateLimited',
  passkey_invalid_enroll_code: 'productError.passkeyInvalidEnrollCode',
  passkey_verification_failed: 'productError.passkeyVerificationFailed',
  passkey_login_failed: 'productError.passkeyLoginFailed',
  passkey_registration_failed: 'productError.passkeyRegistrationFailed',
  passkey_management_unavailable: 'productError.passkeyManagementUnavailable',
  passkey_list_failed: 'productError.passkeyListFailed',
  passkey_enroll_link_failed: 'productError.passkeyEnrollLinkFailed',
  passkey_remove_failed: 'productError.passkeyRemoveFailed',
  passkey_rename_failed: 'productError.passkeyRenameFailed',
  passkey_invalid_request: 'productError.passkeyInvalidRequest',
  passkey_not_found: 'productError.passkeyNotFound',
  request_not_found: 'productError.requestNotFound',
  request_method_not_allowed: 'productError.requestMethodNotAllowed',
  passkey_invalid_response: 'productError.passkeyInvalidResponse',
  passkey_network_failed: 'productError.passkeyNetworkFailed',
  passkey_incomplete: 'productError.passkeyIncomplete',
  passkey_sdk_failed: 'productError.passkeySdkFailed',
  passkey_unknown_credential: 'productError.passkeyUnknownCredential',
  auth_totp_invalid: 'productError.authTotpInvalid',
  auth_recovery_code_invalid: 'productError.authRecoveryCodeInvalid',
  auth_code_rate_limited: 'productError.authCodeRateLimited',
  auth_method_not_configured: 'productError.authMethodNotConfigured',
  auth_totp_unavailable: 'productError.authTotpUnavailable',
  auth_totp_setup_expired: 'productError.authTotpSetupExpired',
  auth_code_login_failed: 'productError.authCodeLoginFailed',
  auth_fallback_status_failed: 'productError.authFallbackStatusFailed',
  auth_totp_setup_failed: 'productError.authTotpSetupFailed',
  auth_recovery_regenerate_failed: 'productError.authRecoveryRegenerateFailed',
  task_cancel_confirm_timeout: 'productError.taskCancelConfirmTimeout',
  group_not_found: 'productError.groupNotFound',
  group_has_live_container: 'productError.groupHasLiveContainer',
  group_delete_check_failed: 'productError.groupDeleteCheckFailed',
  group_delete_failed: 'productError.groupDeleteFailed',
  group_archive_invalid: 'productError.groupArchiveInvalid',
  group_archive_failed: 'productError.groupArchiveFailed',
  group_unarchive_failed: 'productError.groupUnarchiveFailed',
  group_delete_outcome_unknown: 'productError.groupDeleteOutcomeUnknown',
  group_archive_outcome_unknown: 'productError.groupArchiveOutcomeUnknown',
  group_unarchive_outcome_unknown: 'productError.groupUnarchiveOutcomeUnknown',
  internal_error: 'productError.internal',
  http_error: 'productError.http',
  request_failed: 'productError.requestFailed',
} as const;
export type ProductErrorCode = keyof typeof productErrorKeys;
type ErrorKey<Code extends ProductErrorCode> = (typeof productErrorKeys)[Code];
export type ErrorParameters<Code extends ProductErrorCode> = MessageParameters[ErrorKey<Code>];
export type EmptyProductErrorCode = {
  [Code in ProductErrorCode]: keyof (typeof messageDefinitions)[ErrorKey<Code>] extends never ? Code : never;
}[ProductErrorCode];
export type ProductFailure<Code extends ProductErrorCode = ProductErrorCode> = Code extends ProductErrorCode
  ? { readonly code: Code; readonly message: MessageRef<ErrorKey<Code>> }
  : never;

export function productFailure<Code extends ProductErrorCode>(
  code: Code,
  params: ErrorParameters<NoInfer<Code>>,
): ProductFailure<Code> {
  return { code, message: message(productErrorKeys[code], params) } as ProductFailure<Code>;
}

export function productErrorLegacyText(failure: ProductFailure): string {
  const leaf = failure.message.key.slice('productError.'.length) as keyof typeof productErrorZhCN.productError;
  const template = productErrorZhCN.productError[leaf];
  const params: Readonly<Record<string, string | number>> = failure.message.params;
  return template.replace(/{{(\w+)}}/g, (_match, name: string) => String(params[name]));
}

export class ProductError<Code extends ProductErrorCode = ProductErrorCode> extends Error {
  readonly failure: ProductFailure<Code>;
  constructor(code: Code, params: ErrorParameters<NoInfer<Code>>, options?: ErrorOptions) {
    const failure = productFailure(code, params);
    super(productErrorLegacyText(failure), options);
    this.name = 'ProductError';
    this.failure = failure;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function parseProductFailure(value: unknown): ProductFailure | null {
  if (!record(value) || !exactKeys(value, ['code', 'message'])) return null;
  if (typeof value.code !== 'string' || !Object.hasOwn(productErrorKeys, value.code)) return null;
  const code = value.code as ProductErrorCode;
  const ref = value.message;
  if (!record(ref) || !exactKeys(ref, ['key', 'params']) || ref.key !== productErrorKeys[code]) return null;
  if (!record(ref.params)) return null;
  const definitions = messageDefinitions[productErrorKeys[code]];
  if (!exactKeys(ref.params, Object.keys(definitions))) return null;
  for (const [name, type] of Object.entries(definitions)) {
    const param = ref.params[name];
    if (typeof param !== type || (typeof param === 'number' && !Number.isFinite(param))) return null;
  }
  return { code, message: { key: ref.key, params: { ...ref.params } } } as ProductFailure;
}

export function chronicleReadFailure(code: unknown): ProductFailure {
  switch (code) {
    case 'CHRONICLE_INVALID_INPUT':
      return productFailure('chronicle_invalid_input', {});
    case 'CHRONICLE_NOT_FOUND':
      return productFailure('chronicle_not_found', {});
    case 'UNKNOWN_OP':
      return productFailure('chronicle_unknown_op', {});
    case 'CHRONICLE_WRITE_TIMEOUT':
      return productFailure('chronicle_read_timeout', {});
    default:
      return productFailure('chronicle_read_failed', {});
  }
}
