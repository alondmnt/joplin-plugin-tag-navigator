/** Minimal mock of the Joplin plugin API for unit tests. */
const joplin = {
  versionInfo: jest.fn(),
  data: {
    get: jest.fn(),
    put: jest.fn(),
  },
  settings: {
    value: jest.fn(),
    values: jest.fn(),
    setValue: jest.fn(),
    onChange: jest.fn(),
    registerSettings: jest.fn(),
    registerSection: jest.fn(),
  },
  views: {
    panels: {
      create: jest.fn(),
      show: jest.fn(),
      hide: jest.fn(),
      visible: jest.fn(),
      onMessage: jest.fn(),
      postMessage: jest.fn(),
      setHtml: jest.fn(),
      addScript: jest.fn(),
    },
    dialogs: {
      create: jest.fn(),
      showMessageBox: jest.fn(),
      showToast: jest.fn(),
    },
    toolbarButtons: {
      create: jest.fn(),
    },
    menus: { create: jest.fn() },
    menuItems: { create: jest.fn() },
  },
  workspace: {
    filterEditorContextMenu: jest.fn(),
    selectedNote: jest.fn(),
    onNoteChange: jest.fn(),
    onNoteSelectionChange: jest.fn(),
    onSyncComplete: jest.fn(),
  },
  commands: {
    register: jest.fn(),
    execute: jest.fn(),
  },
  contentScripts: {
    register: jest.fn(),
  },
  plugins: {
    register: jest.fn(),
  },
};

export default joplin;
