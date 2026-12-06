import React from 'react';
import { Modal } from './modal';
import { cn } from '@/lib/utils';

export interface LightboxProps {
  isOpen: boolean;
  onClose: () => void;
  src: string | null | undefined;
  alt?: string;
  title?: string;
  caption?: React.ReactNode;
  actions?: React.ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  imageClassName?: string;
}

export const Lightbox: React.FC<LightboxProps> = ({
  isOpen,
  onClose,
  src,
  alt = 'Cover art',
  title = 'COVER ART',
  caption,
  actions,
  size = 'sm',
  className = '',
  imageClassName,
}) => {
  if (!src) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      size={size}
      className={className}
    >
      <img
        src={src}
        alt={alt}
        className={cn('studio-cover-expanded-img', imageClassName)}
      />
      {caption}
      {actions}
    </Modal>
  );
};
