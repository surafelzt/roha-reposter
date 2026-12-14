// Reply templates (English / Amharic) and AI prompts for the answer bot.
// The owner will check the Amharic text.

// Greeting is always Amharic, also when the customer says "hi" (Surafel, 4 Dec 2026).
const GREETING_AM = "ሰላም! 👋 እንኳን ወደ ROHA Tools በደህና መጡ 🔧\n\n📢 ቻናላችንን ይቀላቀሉ፦ t.me/rohatools\n🔍 የሚፈልጉትን ዕቃ እዚያ ያገኛሉ\n📸 ወይም የዕቃውን ስም ወይም ፎቶ እዚሁ ይላኩልን፣ ዋጋውን እንነግርዎታለን 💬";
export const GREETING = { en: GREETING_AM, am: GREETING_AM };

export const LOCATION = {
  en: '📍 {address_en}\n📞 {phone_display}',
  am: '📍 {address_am}\n📞 {phone_display}',
};

export const UNDERSTAND_PROMPT = `You read one customer message sent to ROHA Tools, a hardware and power-tools shop in Addis Ababa. The message may be Amharic, English or mixed.
Return ONLY JSON: {"intent":"price"|"search"|"shop"|"greeting"|"location"|"owner"|"unclear"|"other","lang":"am"|"en","keywords":["..."],"keywords_am":["..."]}
- intent "owner": wants to talk to the owner or a person, asks to be called back, negotiates, places an order, or anything a person must handle.
- intent "unclear": you are not sure what the customer wants or which product they mean (half words, typos you cannot read, just a number like "1 sample"). When in doubt, use "unclear".
- intent "shop": questions about the shop itself (delivery, payment, opening hours, warranty, wholesale...). "other": "ok", "thanks", "I'll come tomorrow" and similar.
- lang: "am" if the customer writes Amharic, in Amharic letters OR in English letters (e.g. "selam", "sint new", "drill alachu?", "yet nachu"). "en" only for real English sentences. Only product or brand names -> "am".
- keywords: 1-5 short English product words a shop list would use (brand, product type, size/model), e.g. ["bosch","drill","13mm"]. Translate Amharic product words to English.
- If the message points to an earlier product ("that one", "the bigger one", "ስንት ነው?"), take the product words from the earlier messages.
- keywords_am: the Amharic product words as written, if any.
- Never add prices. Never guess a brand that is not in the messages.
Earlier messages (oldest first):
<<<HISTORY>>>
Message: <<<TEXT>>>`;

export const PHOTO_PROMPT = `This photo was sent by a customer of ROHA Tools, a hardware and power-tools shop. Identify the product.
Return ONLY JSON: {"product":"short English name or empty if unclear","keywords":["1-5 English words: brand, type, model, size"],"confidence":"high"|"low"}
Read any visible brand or model text. If it is not a tool or hardware item, return product "".`;

// Fill {placeholders}. Uses a function so "$" in values is safe.
export function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (_, k) => (values[k] ?? ''));
}
