import type { Rule } from "./scan";

// What the language guard enforces. The words come from the glossary:
// bobobox-pms-architecture/knowledge/00-source-of-truth/ubiquitous-language.md. A rule bans a word the glossary replaced.
// Living text is checked (source, tests, scripts, CLAUDE.md, the contract, ai-context). Dated plan logs, research records,
// old migrations and the guard's own files are history and are not rewritten. A line that must keep an old word says why:
//   // language-allow(<rule id>): <reason>
const HISTORY = /^(db\/migrations\/|docs\/plans\/|docs\/research\/|tests\/language\/)/;
const formerly = /formerly|was called|renamed from/i;

const rule = (r: Rule): Rule => ({
  ...r,
  exclude: new RegExp(`${HISTORY.source}${r.exclude ? `|${r.exclude.source}` : ""}`),
});

export const RULES: Rule[] = [
  rule({
    id: "system-name",
    prefer: "PMS (Bobobox PMS), the Access Platform's client; 'AU' only ever means the Australian market",
    pattern: /(?<!en-)\bAU\b|Bobobox AU|client:au|"au"/,
    exemptLine: formerly,
  }),
  rule({
    id: "own-name",
    prefer: "Access Platform (access-platform, ACCESS_PLATFORM_): this is not a PMS",
    pattern: /iot-pms(?!-platform)|IoT[ -]PMS|iot_pms|IOT_PMS_/,
    exemptLine: formerly,
  }),
  rule({ id: "x3", prefer: "Access Platform", pattern: /\bx3\b/i, exemptLine: formerly }),
  rule({
    id: "lock-platform",
    prefer: "Access Platform",
    pattern: /lock platform|Lock Platform|lock-platform|LockPlatform/,
    exemptLine: formerly,
  }),
  rule({
    id: "property",
    prefer:
      "vendor property (igloohome's word, kept in the vendor adapter and developer tools); the PMS's word is site",
    pattern:
      /\bpropertyIds?\b|\bproperty_id\b|\bPropertySummary\b|\btoPropertySummary\b|\bpropertyName\b|label="Rooms"|title="Rooms"|Unnamed property/,
    exclude:
      /^(src\/server\/igloohome\/(catalog|client|schemas)|tests\/fixtures\/|scripts\/experiment|src\/server\/application\/try-it|src\/components\/developer\/|src\/app\/\(dashboard\)\/developer\/)/,
  }),
  rule({
    id: "space",
    prefer: "cabin (the only thing the Access Platform serves; rooms are not used)",
    pattern:
      /(?<![-\w])spaces?(?![-\w])|\bSpace[A-Z]\w*|\bspaceId\b|\bspace_id\b|\b(create|update|delete|list)Spaces?\b/,
  }),
  rule({
    id: "on-sale",
    prefer: "on sale / off sale (onSale, on_sale): whether a cabin may be sold; 'active' is not the word",
    pattern:
      /\bspaces\.active\b|\bs\.active\b|\b(input|b|before)\.active\b|\bactive: (true|false|b\.active|s\.active|input\.active)\b|\bactive\?: boolean|^\s*active: boolean;|typeof b\.active|active: spaces\./,
  }),
  rule({ id: "cabin-ref", prefer: "cabin code (cabinCode, cabin_code)", pattern: /\bcabinRefs?\b|\bcabin_ref\b/ }),
  rule({
    id: "vendor-view-names",
    prefer: "vendor property / vendor site view: these are igloohome's, not the cabins'",
    pattern: /\b(RoomView|SiteView)\b/,
  }),
  rule({
    id: "dead-bed-lock-role",
    prefer: "the bed access point (keypad + switch); the bed_lock role is never used",
    pattern: /\bbed_lock\b/,
  }),
  rule({
    id: "status-label",
    prefer: "Expired: one label for the 'expired' state on every staff screen",
    pattern: /label: "Ended"/,
  }),
  rule({
    id: "access-prefix",
    prefer:
      "algopin_requests: the access_ prefix belongs to the contract's tables (keys, credentials, points, events, cursors, cabin links)",
    pattern: /access_codes|\baccessCodes\b|access_code_id|\baccessCodeId\b/,
  }),
  rule({
    id: "topology-names",
    prefer:
      "TopologyView, DeviceGroupView, getTopology, vendorProperties: 'site' is the PMS's word and 'room' is not used",
    pattern: /\bgetSite\b|\bsite\.data\b|\.rooms\b|\brooms:|\brooms\b,/,
  }),
  rule({ id: "name-stutter", prefer: "AccessPointName", pattern: /AccessAccess/ }),
  rule({
    id: "vendor-words-in-neutral-layers",
    prefer: "neutral words: the contract and the API never name the vendor, algoPINs or Bridges",
    pattern: /igloohome|algoPIN|algopin|\bBridge\b/,
    include: /^(docs\/contracts\/|src\/app\/api\/access\/)/,
  }),
];
