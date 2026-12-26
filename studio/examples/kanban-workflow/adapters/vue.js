import { defineComponent, h, ref, watchPostEffect } from 'vue';
import { mount } from './mount.js';

export const RunView = defineComponent({
  props: { entryId: {type: String, required: true}, runId: String },
  setup(props) {
    const root = ref();
    watchPostEffect(cleanup => {
      if (root.value) cleanup(mount(root.value, props.entryId, props.runId));
    });
    return () => h('div', {ref: root, style: {height: '100%'}});
  },
});
