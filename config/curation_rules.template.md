# Curation Rules

Ranking rules for the feed and email digests. A human edits the manual section;
the host appends to the feedback section when feedback promotes a rule, and
Hermes may move a proven feedback rule into the manual section. Scoring reads
these two sections. The last section is a retired archive: nothing writes to it
any more and scoring does not read it; it only keeps rules archived in the past
from being re-added through feedback dedup. The order of the sections is a
contract the writers depend on.

This file is the product seed. The live copy lives in the config root
(`~/.nanoclaw/config/curation_rules.md` by default) and is created from this
template on first start. Edit the live copy, not this one.

The section names are deliberately not repeated in this paragraph: the shape
test locates each heading with a plain substring search, so a prose mention
above the real heading would match first.

## 手写规则

### 全局规则

### AI 频道专项

### Deep 频道专项

### News 频道专项

### Email 摘要专项

## 反馈自动追加

<!-- The host appends rules here with provenance comments. Do not hand-edit. -->

## Hermes 综合归档

<!-- Retired. Rules Hermes archived in the past; no longer written or read for
     scoring. Kept so an archived rule cannot resurrect itself through
     feedback dedup. -->
