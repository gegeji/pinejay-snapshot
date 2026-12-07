export const widgetDetailCopyDefinitions = {
  'widgetDetail.loading': {},
  'widgetDetail.loadingWidget': {},
  'widgetDetail.deleted': {},
  'widgetDetail.deletedMessage': {},
  'widgetDetail.backToList': {},
  'widgetDetail.loadFailed': {},
  'widgetDetail.notFound': {},
  'widgetDetail.delete': {},
  'widgetDetail.deleteConfirmTitle': { title: 'string' },
  'widgetDetail.deleteConfirmWarning': {},
  'widgetDetail.deleteCancel': {},
  'widgetDetail.deleteConfirm': {},
  'widgetDetail.deleting': {},
  'widgetDetail.from': { name: 'string' },
} as const;

export const widgetDetailCopyZhCN = {
  widgetDetail: {
    loading: '加载中…',
    loadingWidget: '正在加载 Widget…',
    deleted: '已删除',
    deletedMessage: '此 Widget 已被删除。',
    backToList: '返回列表',
    loadFailed: '加载失败',
    notFound: 'Widget 不存在',
    delete: '删除',
    deleteConfirmTitle: '删除「{{title}}」？',
    deleteConfirmWarning: '此操作不可撤销。',
    deleteCancel: '取消',
    deleteConfirm: '确认删除',
    deleting: '正在删除…',
    from: '来自 {{name}}',
  },
};

export const widgetDetailCopyEn = {
  widgetDetail: {
    loading: 'Loading…',
    loadingWidget: 'Loading Widget…',
    deleted: 'Deleted',
    deletedMessage: 'This Widget has been deleted.',
    backToList: 'Back to List',
    loadFailed: 'Load Failed',
    notFound: 'Widget not found',
    delete: 'Delete',
    deleteConfirmTitle: 'Delete "{{title}}"?',
    deleteConfirmWarning: 'This action cannot be undone.',
    deleteCancel: 'Cancel',
    deleteConfirm: 'Confirm Delete',
    deleting: 'Deleting…',
    from: 'From {{name}}',
  },
};

export const widgetDetailCopyZhHK = {
  widgetDetail: {
    loading: '載入中…',
    loadingWidget: '正在載入 Widget…',
    deleted: '已刪除',
    deletedMessage: '此 Widget 已被刪除。',
    backToList: '返回清單',
    loadFailed: '載入失敗',
    notFound: '找不到 Widget',
    delete: '刪除',
    deleteConfirmTitle: '刪除「{{title}}」？',
    deleteConfirmWarning: '此操作無法復原。',
    deleteCancel: '取消',
    deleteConfirm: '確認刪除',
    deleting: '正在刪除…',
    from: '來自 {{name}}',
  },
} as const;
export const widgetDetailCopyJa = {
  widgetDetail: {
    loading: '読み込み中…',
    loadingWidget: 'ウィジェットを読み込み中…',
    deleted: '削除済み',
    deletedMessage: 'このウィジェットは削除されました。',
    backToList: '一覧へ戻る',
    loadFailed: '読み込み失敗',
    notFound: 'ウィジェットが見つかりません',
    delete: '削除',
    deleteConfirmTitle: '「{{title}}」を削除しますか？',
    deleteConfirmWarning: 'この操作は取り消せません。',
    deleteCancel: 'キャンセル',
    deleteConfirm: '削除を確定',
    deleting: '削除中…',
    from: '{{name}} から',
  },
} as const;
export const widgetDetailCopyResources = {
  'zh-CN': { translation: widgetDetailCopyZhCN },
  en: { translation: widgetDetailCopyEn },
  'zh-HK': { translation: widgetDetailCopyZhHK },
  ja: { translation: widgetDetailCopyJa },
} as const;
