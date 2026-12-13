module.exports = {
  super: 'java/lang/Object',
  interfaces: ['java/lang/Cloneable'],
  isAbstract: true,
  methods: {
    '<init>()V': () => {},
    'getX()D': { isAbstract: true },
    'getY()D': { isAbstract: true },
    'setLocation(DD)V': { isAbstract: true },
  },
};
