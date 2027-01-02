import postcss from 'postcss'

// Touch browsers can keep :hover matched after a tap, even across Back.
// Apply the same policy to global styles and lazy-loaded Vue components.
export default {
  plugins: [{
    postcssPlugin: 'ciao-hover-media',
    Once(root) {
      if (root.source?.input.file?.includes('/node_modules/')) return
      root.walkRules(rule => {
        if (!rule.selector.includes(':hover')) return
        const parent = rule.parent
        if (parent.type === 'atrule' && parent.name === 'media' && parent.params.includes('(hover: hover)')) return

        // Keep sibling selectors such as :focus-visible and .active unconditional.
        const hover = rule.selectors.filter(selector => selector.includes(':hover'))
        const rest = rule.selectors.filter(selector => !selector.includes(':hover'))
        const media = postcss.atRule({ name: 'media', params: '(hover: hover)' })
        media.append(rule.clone({ selector: hover.join(', ') }))
        rule.after(media)
        if (rest.length) rule.selectors = rest
        else rule.remove()
      })
    },
  }],
}
