'use strict';

const {jreClassInfo} = require('../java-frontend/jreMetadata');

// Some JDK exceptions are outside the executable JRE shim.
const JDK_EXCEPTION_SUPER = new Map([
  ['java/io/IOException', 'java/lang/Exception'],
  ['java/net/MalformedURLException', 'java/io/IOException'],
  ['java/nio/channels/FileLockInterruptionException', 'java/io/IOException'],
  ['java/lang/InterruptedException', 'java/lang/Exception'],
  ['java/text/ParseException', 'java/lang/Exception'],
  ['java/util/IllegalFormatException', 'java/lang/IllegalArgumentException'],
  ['java/util/UnknownFormatFlagsException', 'java/util/IllegalFormatException'],
  ['java/util/DuplicateFormatFlagsException', 'java/util/IllegalFormatException'],
  ['java/nio/charset/UnsupportedCharsetException', 'java/lang/IllegalArgumentException'],
]);

function exceptionSuperType(type, model) {
  return model?.superOf?.get(type) || JDK_EXCEPTION_SUPER.get(type) || jreClassInfo(type)?.superName || null;
}

function isAssignableExceptionType(thrownType, catchType, model) {
  const seen = new Set();
  for (let current = thrownType; current && !seen.has(current); current = exceptionSuperType(current, model)) {
    if (current === catchType) return true;
    seen.add(current);
  }
  return false;
}

module.exports = {exceptionSuperType, isAssignableExceptionType};
