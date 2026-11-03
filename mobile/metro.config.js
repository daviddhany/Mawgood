// Lets the app reuse the web app's English/Arabic dictionaries in ../public/js/locales.
const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
config.watchFolders = [path.resolve(__dirname, '../public/js/locales')];
module.exports = config;
