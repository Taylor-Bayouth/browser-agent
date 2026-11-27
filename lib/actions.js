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
//   args         arg name → type. 'string' | 'number' | 'boolean'; a trailing
//                '?' marks the arg optional
//   argDocs      arg name → one-line description, shown in the tool definition
//   argEnums     arg name → allowed values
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
    args: { key: 'string' },
    argEnums: { key: PRESS_KEYS },
    argDocs: { key: 'The key to press.' },
    description: 'Press one key at the current focus.',
  },
  scroll: {
    requiresRef: false,
    args: { direction: 'string', amount: 'number?' },
    argEnums: { direction: ['up', 'down', 'left', 'right'] },
    argDocs: {
      direction: 'Which way to scroll.',
      amount: 'Pixels to scroll. Default: most of one screen.',
    },
    description: 'Scroll the page with the real mouse wheel.',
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
