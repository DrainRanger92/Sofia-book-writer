/**
 * Совместимость импорта: промпты вынесены в провайдер-нейтральный
 * `adapters/llm-prompts.ts` и используются и Gemini, и opencode-go.
 */
export {
  EDIT_PLAN_RESPONSE_SCHEMA,
  FORMAT_TRANSCRIPT_SYSTEM_PROMPT,
  PLAN_EDIT_SYSTEM_PROMPT,
  formatTranscriptUserPrompt,
  numberedChapterText,
  planEditUserPrompt,
} from "../llm-prompts.js";
