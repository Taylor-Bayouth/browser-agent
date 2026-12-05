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
//   awaitChange  false when the page should be re-read straight after the action
//                instead of waiting for it to differ (see lib/observe.js)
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
    args: {},
    changesPage: false,
    description: 'Read the current page: URL, title, scroll position, and a reading-order listing of what is on screen. Each line starts with a ref such as [@e12]; pass refs to the other tools. A ref keeps naming the same thing for as long as that thing is on the page. A link to the same site is shown by its path, such as -> /about. Call this first, and again whenever you need a fresh look.',
  },
  click: {
    requiresRef: true,
    refType: ['e', 't'],
    args: {},
    description: 'Click a node with the real mouse. Prefer @e refs (links, buttons, inputs). Use an @t ref only when the thing to click appears only as text.',
  },
  hover: {
    requiresRef: true,
    refType: ['e', 't'],
    args: {},
    description: 'Move the real mouse onto a node and leave it there, without clicking: for menus and tips that open when the mouse rests on something.',
  },
  upload_file: {
    requiresRef: true,
    refType: ['e'],
    args: { file: 'string' },
    argDocs: { file: 'The name of a file in the upload folder.' },
    description: 'Choose a file for a file field: clicks the field, or the button that opens the file chooser, with the real mouse, and gives the browser the named file. Only files in the upload folder set in the settings can be given.',
  },
  type: {
    requiresRef: true,
    refType: ['e'],
    args: { text: 'string', clear: 'boolean?', submit: 'boolean?' },
    argDocs: {
      text: 'The text to type.',
      clear: 'Set false to add to what is already in the field. By default the field is replaced.',
      submit: 'Set true to press Enter after typing, for example to run a search.',
    },
    description: 'Click a field to focus it, then type into it with the real keyboard. Does not submit unless submit is true.',
  },
  press: {
    requiresRef: false,
    args: { key: 'string', modifiers: 'string[]?' },
    argEnums: { modifiers: MODIFIERS },
    argAliases: { modifiers: MODIFIER_ALIASES },
    argRules: { key: keyArg },
    argDocs: {
      key: `The key: ${PRESS_KEYS.join(', ')}, or one character such as a.`,
      modifiers: 'Keys to hold down while it is pressed, for example ["Shift"] with Tab to move back. ' +
        'Command works only with the keys that edit or move inside the page: a, z, the arrow keys and Backspace.',
    },
    description: 'Press one key, or a key combination, at the current focus.',
  },
  answer_dialog: {
    requiresRef: false,
    args: { accept: 'boolean', text: 'string?' },
    argDocs: {
      accept: 'true for OK (or, on "leave this page?", Leave); false for Cancel (or Stay).',
      text: 'For a dialog that asks a question: the answer, typed in before OK. One line.',
    },
    description: 'Answer the dialog the page is showing (a message, a confirmation, a question, or "leave this page?"), with the real keyboard. While one is open the page cannot be read or used.',
  },
  scroll: {
    requiresRef: false,
    optionalRef: true,
    refType: ['e', 't', 'r'],
    args: { direction: 'string', amount: 'number?' },
    argEnums: { direction: ['up', 'down', 'left', 'right'] },
    argDocs: {
      direction: 'Which way to scroll.',
      amount: 'Pixels to scroll. Default: most of one screen, or of the frame when the ref is in one.',
    },
    description: 'Scroll with the real mouse wheel. Without a ref the page scrolls; with one, the wheel turns over that node, so what scrolls there does: the frame it is in, or a box with a scroll bar of its own.',
  },
  navigate: {
    requiresRef: false,
    args: { url: 'string' },
    argDocs: { url: 'Where to go: a whole address, a bare host such as example.com, or a path on the current site such as /about, as links to the same site are shown. Only http and https are allowed.' },
    description: 'Load a URL in the current tab.',
  },
  back: {
    requiresRef: false,
    args: {},
    description: 'Go back one page in this tab, like the browser Back button. Use it to return to a list after opening one of its items.',
  },
  list_tabs: {
    requiresRef: false,
    args: {},
    changesPage: false,
    description: 'List the open tabs by number, with their titles and addresses. The one being read is marked with *.',
  },
  switch_tab: {
    requiresRef: false,
    args: { tab: 'number' },
    argDocs: { tab: 'The number of the tab, from list_tabs.' },
    awaitChange: false,   // another tab is another page: read it at once
    description: 'Read and act on another open tab from now on, and bring it to the front.',
  },
  close_tab: {
    requiresRef: false,
    args: { tab: 'number' },
    argDocs: { tab: 'The number of the tab, from list_tabs.' },
    awaitChange: false,
    description: 'Close an open tab. Closing the one being read moves to the tab used before it. The last tab cannot be closed.',
  },
  wait: {
    requiresRef: false,
    args: { ms: 'number' },
    argDocs: { ms: 'Milliseconds to wait, at most 30000.' },
    awaitChange: false,   // the pause is the wait; don't also hold on for the page to differ
    description: 'Pause, for example while an animation or a slow update finishes.',
  },
  read_text: {
    requiresRef: true,
    refType: ['e', 't'],
    args: {},
    changesPage: false,
    description: 'Read the full text of one node. Lines in the page listing are shortened; use this when you need all of it.',
  },
  take_screenshot: {
    requiresRef: false,
    optionalRef: true,
    refType: ['e', 't', 'r'],
    args: {},
    changesPage: false,
    description: 'Save a picture of the visible page, or of just one node when ref is given. Use it for content the listing cannot describe, shown as [@r…] lines: charts, maps, images, canvases, CAPTCHAs.',
  },
  capture_burst: {
    requiresRef: false,
    optionalRef: true,
    refType: ['e', 't', 'r'],
    args: {},
    changesPage: false,
    description: 'Take 25 pictures over 5 seconds, one every 0.2 seconds, of the visible page, or of just one node when ref is given: for what one picture misses, such as a moment in a video, a frame of an animation, or something that shows only briefly. They go in the burst folder, and each use replaces the pictures of the last one. To keep one, use keep_frame.',
  },
  keep_frame: {
    requiresRef: false,
    args: { frame: 'number' },
    argDocs: { frame: 'The number of the picture from the last capture_burst, 1 to 25.' },
    changesPage: false,
    description: 'Save one picture from the last capture_burst in the folder, where it stays.',
  },
  get_files: {
    requiresRef: false,
    args: {},
    changesPage: false,
    description: 'List the files on the page: the downloadable files it links to (PDFs, spreadsheets, archives and so on) with their URLs, and the image files it uses ([@v…] refs, most prominent first). Pass a URL or a ref to save_file.',
  },
  save_file: {
    requiresRef: false,
    optionalRef: true,
    refType: ['v', 'r', 't'],
    args: { url: 'string?' },
    argDocs: { url: 'URL of the file, from get_files or from a link on the page (a path such as /files/report.pdf is fine).' },
    changesPage: false,
    description: 'Download a file to disk. Give either the url of a file, or the ref of an image to save the original: an image line of the listing ([@t…] image or [@r…]), or an image file from get_files ([@v…]).',
  },
};

module.exports = ACTIONS;
