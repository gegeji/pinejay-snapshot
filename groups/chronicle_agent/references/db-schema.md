# Chronicle 读取参考

先用 `chronicle_query(op="schema")` 查看当前表和字段。读操作使用 `argv` 字符串数组，视图筛选是数组中的一个 JSON 字符串；写操作使用具名 `fields`。

| 需要什么 | 操作 |
| --- | --- |
| 按名字找实体 | `list-entities`，参数 `--q 名字 --type person --limit 20`；加 `--with-counts 1` 另返回总数和各类型数量 |
| 人物档案 | `view-profile`，JSON 含 entity_id，可选 as_of；`counts` 是各节总数 |
| 档案一节翻页 | `view-profile-section`，JSON 含 entity_id、section（fact、happened、view、plan、mentioned_in、occurrences），可选 as_of、limit、offset |
| 亲属称谓和路径 | `view-kinship`，JSON 含 entity_id，可选 as_of |
| 一件发生的事 | `view-occurrence`，JSON 含 occurrence_id，可选 as_of |
| 按发生时间查 | `view-timeline`，JSON 可含 from、to、entity_id、as_of |
| 某天讲过什么 | `view-day`，JSON 含 date |
| 片段原文和摘录 | `view-fragment`，JSON 含 fragment_id |
| 查某人的陈述 | `query-statements`，JSON 可含 subject_id、fragment_id、kind、as_of |
| 分页筛选陈述 | `list-statements`，JSON 可含 kind、q、entity_id、holder_id、since、until、rank、limit、offset |
| 按词检索 | `search`，参数为关键词 |
| 发生的事标题搜索 | `query-occurrences`，JSON 可含 q、from、to、entity_id |
| 久未提到的人 | `query-dormant-entities`，参数为天数 |
| 旧事件链接 | `resolve-legacy-event`，JSON 含 event_id |
| 文档出处 | `query-source-documents`、`search-sources` |

原文在 fragments，陈述在 statements。subject_id 是说的是谁，object_id 是宾语，holder_id 是谁的说法，occurrence_id 是归属的发生的事。holder_id 为空表示来源不明。said_at 是讲述日期，valid_from、valid_to 是现实中成立的时间，created_at 是入库时间，三者不能替代。

陈述的 excerpt、span_start、span_end 指向所属片段的原文，位置以 UTF-16 代码单元计。再讲、更正和矛盾关系在 statement_links；采信等级变化在 statement_rank_changes。被更正的内容保留作历史，撤回表示抽取有错。

entities 只保存身份索引，别名和称呼可查 entity_names。属性用 query-attributes 查看；亲属、住处、任职和称呼用有出处的陈述表达。人物档案和时间线由视图计算。

`query-sql` 只接受一条只读 SQL，先确认 schema，再查当前表。查询返回空时说明没有找到，不凭旧记忆填补。旧事件编号必须经过映射，一对多时分别读取，不能把它直接当作发生的事编号。
