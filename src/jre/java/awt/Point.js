const { writeField } = require('../../../core/objectModel');
const { toInt } = require('../../../core/javaNumeric');
function setFields(obj) {
  obj.fields = obj.fields || {};
  writeField(obj.fields, 'java/awt/Point.x', obj.x);
  writeField(obj.fields, 'java/awt/Point.y', obj.y);
}

module.exports = {
  super: 'java/awt/geom/Point2D',
  fields: {
    'x:I': 0,
    'y:I': 0,
  },
  methods: {
    '<init>()V': (jvm, obj) => {
      obj.x = 0;
      obj.y = 0;
      setFields(obj);
    },
    '<init>(II)V': (jvm, obj, args) => {
      obj.x = args[0];
      obj.y = args[1];
      setFields(obj);
    },
    '<init>(Ljava/awt/Point;)V': (jvm, obj, args) => {
      obj.x = args[0] ? args[0].x : 0;
      obj.y = args[0] ? args[0].y : 0;
      setFields(obj);
    },
    'getX()D': (jvm, obj) => obj.x,
    'getY()D': (jvm, obj) => obj.y,
    'setLocation(DD)V': (jvm, obj, args) => {
      obj.x = toInt(Math.floor(args[0] + 0.5));
      obj.y = toInt(Math.floor(args[1] + 0.5));
      setFields(obj);
    },
  },
};
