import { defineComponent, h, ref, watchPostEffect, type PropType } from 'vue';
import type { BotLayout } from 'steamharness';
import { connect } from './connect';

export const BotChat = defineComponent({
  props: {
    entryId: { type: String, required: true }, conversationId: { type: String, required: true },
    mode: { type: String as PropType<BotLayout>, default: 'conversation' },
  },
  setup(props) {
    const root = ref<HTMLDivElement>();
    watchPostEffect(cleanup => {
      if (root.value) cleanup(connect(root.value, props.entryId, props.conversationId, props.mode));
    });
    return () => h('div', { ref: root, style: { height: '100%', minHeight: 0 } });
  },
});
