// shadcn/ui New York (MIT, see scripts/shadcn.LICENSE). The editor uses its
// compact, scoped stylesheet in place of a Tailwind preflight in the reader.
import type { ComponentProps } from 'react'
import { Slot } from '@radix-ui/react-slot'
import * as SeparatorPrimitive from '@radix-ui/react-separator'
import { cva, type VariantProps } from 'class-variance-authority'
import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
const buttonVariants = cva('control', {
  variants: {
    variant: {
      default: 'primary',
      ghost: 'ghost',
      outline: 'outline',
      secondary: 'secondary',
      link: 'link',
      destructive: 'destructive',
    },
    size: {
      default: 'normal',
      xs: 'compact',
      sm: 'small',
      lg: 'large',
      icon: 'icon',
      'icon-sm': 'icon-small',
      'icon-xs': 'icon-compact',
      'icon-lg': 'icon-large',
    },
  },
  defaultVariants: { variant: 'ghost', size: 'default' },
})
export function Button({
  className,
  variant = 'ghost',
  size = 'default',
  asChild = false,
  ...props
}: ComponentProps<'button'> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : 'button'
  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}
export function Input({ className, type, ...props }: ComponentProps<'input'>) {
  return <input type={type} data-slot="input" className={cn('field', className)} {...props} />
}
export function Separator({
  className,
  orientation = 'horizontal',
  decorative = true,
  ...props
}: ComponentProps<typeof SeparatorPrimitive.Root>) {
  return (
    <SeparatorPrimitive.Root
      data-slot="separator"
      decorative={decorative}
      orientation={orientation}
      className={cn('rule', className)}
      {...props}
    />
  )
}
