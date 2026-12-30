'use strict';

// Single source of truth for what the browser can be asked to do. The
// validator, the executor, and the OpenAI tool definitions (lib/tools.js) are
// all derived from this registry, so they cannot drift apart.
//
// Schema per action:
//   description  what the action does, written for the model that will call it
//   requiresRef  the action targets a node from the page listing
//   optionalRef  the action accepts a ref but also works without one
//   refType      allowed ref-type letters, e.g. ['e', 't'] (needed with either ref flag)
//   args         arg name → type. 'string' | 'number' | 'boolean' | 'string[]'; a trailing
//                '?' marks the arg optional
//   argDocs      arg name → one-line description, shown in the tool definition
//   argEnums     arg name → allowed values (for a list, the values its items may take)
//   argAliases   arg name → { other spelling: allowed value }, taken for it
//   argRules     arg name → function(value) → { value } or { error }, for an
//                argument a list of values cannot describe
//   changesPage  false for actions that only read. After any other action the
//                page listing is stale: refs must be read again before the next
//                ref-taking action (see lib/browser.js)
//   acts         false for actions that change the page shown and nothing on the
//                site itself: they move about. Any other action (but for those
//                that only read) may have sent, saved or bought something, so a
//                host must not simply do it again
//   awaitChange  false when a page that reads the same after the action is not
//                to be reported as "the page did not change" (see lib/browser.js).
//                The page is waited for after every action either way.
//
// Ref types: @e interactive element, @t text (an image the page shows is listed
// as text, by its description), @r unreadable region (canvas, image,
// cross-origin iframe), @v image file (listed by get_files, not in the page
// listing).

// Keys `press` accepts, under the names models already use for them (the DOM
// spelling, with "Space" for the space bar). lib/executors/os.js maps them to
// the driver's own names.
const PRESS_KEYS = [
  'Enter', 'Tab', 'Escape', 'Backspace', 'Space',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown',
];

// The keys press can hold down with another, under the Mac's names. (Ctrl, Alt,
// Cmd and Meta are taken for them too: see MODIFIER_ALIASES.)
const MODIFIERS = ['Shift', 'Control', 'Option', 'Command'];
const MODIFIER_ALIASES = { ctrl: 'Control', alt: 'Option', cmd: 'Command', meta: 'Command' };

// The key a press names: one of PRESS_KEYS, in any case — or one character
// (a letter, a digit, a punctuation mark), as it is typed. Returns { value }
// in the spelling used from here on, or { error }.
function keyArg(value) {
  if (value === ' ') return { value: 'Space' };
  const named = PRESS_KEYS.find(k => k.toLowerCase() === String(value).trim().toLowerCase());
  if (named) return { value: named };
  const chars = [...String(value)];
  if (chars.length === 1 && /^[\p{L}\p{N}\p{P}\p{S}]$/u.test(chars[0])) return { value: chars[0] };
  return { error: `arg "key" must be one of ${PRESS_KEYS.join(', ')}, or one character such as a; got "${value}"` };
}

const ACTIONS = {
  read_page: {
    requiresRef: false,
    args: { whole: 'boolean?' },
    argDocs: { whole: 'true to list the whole page, not just the screen and one screen below. Costs more; for a long list or table.' },
    changesPage: false,
    description: "Read the page again: address, title, scroll position, and the listing of the screen and one screen below. Every step's result already includes the page; call this only to look again. With whole: true, list the whole page, for a long list or table you need all of.",
  },
  click: {
    requiresRef: true,
    refType: ['e', 't', 'r'],
    args: {},
    description: "Click a node. Use an @e ref; an @t or @r ref only when the thing to click shows only as text, or as a picture or video.",
  },
  hover: {
    acts: false,
    requiresRef: true,
    refType: ['e', 't', 'r'],
    args: {},
    description: "Rest the mouse on a node without clicking, for menus and tips that open on hover.",
  },
  upload_file: {
    requiresRef: true,
    refType: ['e'],
    args: { file: 'string' },
    argDocs: { file: "A file name in the upload folder." },
    description: "Give a file to a file field: clicks the field (or the button that opens the file chooser) and picks the named file from the upload folder.",
  },
  type: {
    requiresRef: true,
    refType: ['e'],
    args: { text: 'string', clear: 'boolean?', submit: 'boolean?' },
    argDocs: {
      text: 'The text to type.',
      clear: "false to add to what the field already holds.",
      submit: "true to press Enter after typing, for example to run a search.",
    },
    description: "Click a field and type into it. Replaces what the field holds unless clear is false; presses Enter afterwards only if submit is true.",
  },
  press: {
    requiresRef: false,
    args: { key: 'string', modifiers: 'string[]?' },
    argEnums: { modifiers: MODIFIERS },
    argAliases: { modifiers: MODIFIER_ALIASES },
    argRules: { key: keyArg },
    argDocs: {
      key: `The key: ${PRESS_KEYS.join(', ')}, or one character such as a.`,
      modifiers: 'Keys held down meanwhile, such as ["Shift"] with Tab. Command works only with a, z, the arrow keys and Backspace.',
    },
    description: "Press a key or key combination where the focus is.",
  },
  answer_dialog: {
    requiresRef: false,
    args: { accept: 'boolean', text: 'string?' },
    argDocs: {
      accept: "true for OK (or Leave), false for Cancel (or Stay).",
      text: "The answer to a question, typed before OK. One line.",
    },
    description: "Answer the dialog the page is showing: a message, a confirmation, a question, or \"leave this page?\". The page cannot be used until it is answered.",
  },
  scroll: {
    acts: false,
    requiresRef: false,
    optionalRef: true,
    refType: ['e', 't', 'r'],
    args: { direction: 'string', amount: 'number?' },
    argEnums: { direction: ['up', 'down', 'left', 'right'] },
    argDocs: {
      direction: "Which way.",
      amount: "Pixels. Default: most of a screen, or of the frame.",
    },
    description: "Scroll with the mouse wheel: the page, or with a ref the box or frame that node is in.",
  },
  navigate: {
    acts: false,
    requiresRef: false,
    args: { url: 'string' },
    argDocs: { url: "A whole address, a host such as example.com, or a path on this site such as /about. Copy a shortened address (with …) exactly as listed. http and https only." },
    description: "Load an address in this tab. Prefer clicking a link you can see.",
  },
  back: {
    acts: false,
    requiresRef: false,
    args: {},
    description: "Go back one page in this tab, like the Back button.",
  },
  list_tabs: {
    requiresRef: false,
    args: {},
    changesPage: false,
    description: "List the open tabs: number, title, address. * marks the one being read.",
  },
  switch_tab: {
    acts: false,
    requiresRef: false,
    args: { tab: 'number' },
    argDocs: { tab: 'Its number from list_tabs.' },
    awaitChange: false,   // not read: the controller answers the tab tools itself (_tabCall)
    description: "Read and act on another tab from now on, and bring it to the front.",
  },
  close_tab: {
    acts: false,
    requiresRef: false,
    args: { tab: 'number' },
    argDocs: { tab: 'Its number from list_tabs.' },
    awaitChange: false,
    description: "Close a tab. Closing the one being read goes back to the one used before it; the last tab cannot be closed.",
  },
  wait: {
    acts: false,
    requiresRef: false,
    args: { ms: 'number' },
    argDocs: { ms: "Milliseconds, at most 30000." },
    awaitChange: false,   // a page that reads the same after a pause is no news
    description: "Pause, for example while something loads or an animation finishes.",
  },
  read_text: {
    requiresRef: true,
    refType: ['e', 't'],
    args: {},
    changesPage: false,
    description: "Read the whole text of one node: listing lines are shortened.",
  },
  take_screenshot: {
    requiresRef: false,
    optionalRef: true,
    refType: ['e', 't', 'r'],
    args: {},
    changesPage: false,
    description: "Save a picture of the visible page, or of one node with a ref: for what the listing cannot describe, such as [@r…] charts, maps, images and CAPTCHAs.",
  },
  capture_burst: {
    requiresRef: false,
    optionalRef: true,
    refType: ['e', 't', 'r'],
    args: {},
    changesPage: false,
    description: "Take 25 pictures over 5 seconds, one every 0.2 s, of the page or of one node: for video, animations and anything that shows only briefly. Each burst replaces the last; keep_frame keeps one.",
  },
  keep_frame: {
    requiresRef: false,
    args: { frame: 'number' },
    argDocs: { frame: "Its number in the last burst, 1 to 25." },
    changesPage: false,
    description: "Keep one picture of the last burst in the folder.",
  },
  get_files: {
    requiresRef: false,
    args: {},
    changesPage: false,
    description: "List the page's files: the downloadable files it links to (PDFs, spreadsheets, archives…) and the image files it uses ([@v…], most prominent first). save_file takes a url or ref from it.",
  },
  save_file: {
    requiresRef: false,
    optionalRef: true,
    refType: ['v', 'r', 't'],
    args: { url: 'string?' },
    argDocs: { url: "The file's address, from get_files or a link; a path on this site is fine." },
    changesPage: false,
    description: "Download a file: by url, or by ref to save an image's original ([@t…] image, [@r…], or [@v…] from get_files).",
  },
};

module.exports = ACTIONS;
