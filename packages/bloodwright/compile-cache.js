import nodeModule from 'node:module';

// Node keeps compiled code between runs for everything imported after this module. Coverage is less precise with it.
if (!process.env.NODE_V8_COVERAGE) nodeModule.enableCompileCache();
