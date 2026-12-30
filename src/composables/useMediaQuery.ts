import { ref, type Ref } from 'vue'

/** 纯 Windows PC 桌面端：移动端与触屏媒体查询恒为 false */
export function useMediaQuery(_query: string): Ref<boolean> {
  return ref(false)
}

export const MQ = {
  phone: '(max-width: 720px)',
  compact: '(max-width: 600px)',
  narrow: '(max-width: 380px)',
  touch: '(hover: none) and (pointer: coarse)',
} as const

export function matchesMQ(_query: string): boolean {
  return false
}
