from __future__ import annotations

import re

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Marker, MarkerCategory
from video_explorer_common.db.session import async_session
from video_explorer_common.log import get_logger

from app.schemas.marker_category import (
    MarkerCategoryCreate,
    MarkerCategoryRead,
    MarkerCategoryUpdate,
)

router = APIRouter(prefix="/marker-categories", tags=["marker-categories"])
log = get_logger("backend.marker_categories")


_SLUG_RE = re.compile(r"[^a-z0-9]+")


def _slugify(label: str) -> str:
    base = _SLUG_RE.sub("-", label.strip().lower()).strip("-")
    return base or "category"


async def _unique_slug(session: AsyncSession, label: str) -> str:
    base = _slugify(label)
    candidate = base
    suffix = 2
    while True:
        existing = await session.execute(
            select(MarkerCategory.id).where(MarkerCategory.slug == candidate)
        )
        if existing.scalar_one_or_none() is None:
            return candidate
        candidate = f"{base}-{suffix}"
        suffix += 1


@router.get("", response_model=list[MarkerCategoryRead])
async def list_categories(
    session: AsyncSession = Depends(async_session),
) -> list[MarkerCategoryRead]:
    res = await session.execute(
        select(MarkerCategory).order_by(
            MarkerCategory.sort_order.asc(), MarkerCategory.created_at.asc()
        )
    )
    return [MarkerCategoryRead.model_validate(c) for c in res.scalars().all()]


@router.post("", response_model=MarkerCategoryRead, status_code=status.HTTP_201_CREATED)
async def create_category(
    payload: MarkerCategoryCreate, session: AsyncSession = Depends(async_session)
) -> MarkerCategoryRead:
    slug = await _unique_slug(session, payload.label)
    sort_order = payload.sort_order
    if sort_order is None:
        max_so = await session.execute(select(func.max(MarkerCategory.sort_order)))
        current = max_so.scalar_one_or_none()
        sort_order = (current + 1) if current is not None else 0

    category = MarkerCategory(
        slug=slug,
        label=payload.label.strip(),
        color=payload.color,
        icon=payload.icon,
        sort_order=sort_order,
    )
    session.add(category)
    await session.commit()
    await session.refresh(category)
    log.info("marker_category_created", id=category.id, slug=category.slug)
    return MarkerCategoryRead.model_validate(category)


@router.patch("/{category_id}", response_model=MarkerCategoryRead)
async def update_category(
    category_id: str,
    payload: MarkerCategoryUpdate,
    session: AsyncSession = Depends(async_session),
) -> MarkerCategoryRead:
    category = await session.get(MarkerCategory, category_id)
    if category is None:
        raise HTTPException(status_code=404, detail="Marker category not found")

    data = payload.model_dump(exclude_unset=True)
    color_changed = False
    new_color: str | None = None

    if "label" in data and data["label"] is not None:
        category.label = data["label"].strip()
    if "color" in data and data["color"] is not None and data["color"] != category.color:
        new_color = data["color"]
        category.color = new_color
        color_changed = True
    if "icon" in data:
        # null intentionally clears the icon; empty string normalises to null.
        raw = data["icon"]
        category.icon = raw if raw else None
    if "sort_order" in data and data["sort_order"] is not None:
        category.sort_order = data["sort_order"]

    if color_changed and new_color is not None:
        await session.execute(
            update(Marker)
            .where(Marker.category == category.slug)
            .values(color=new_color)
        )

    await session.commit()
    await session.refresh(category)
    log.info(
        "marker_category_updated",
        id=category.id,
        slug=category.slug,
        fields=list(data.keys()),
        color_propagated=color_changed,
    )
    return MarkerCategoryRead.model_validate(category)


@router.delete("/{category_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_category(
    category_id: str, session: AsyncSession = Depends(async_session)
) -> None:
    category = await session.get(MarkerCategory, category_id)
    if category is None:
        raise HTTPException(status_code=404, detail="Marker category not found")

    count_res = await session.execute(
        select(func.count()).select_from(Marker).where(Marker.category == category.slug)
    )
    marker_count = int(count_res.scalar_one())
    if marker_count > 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "message": "Marker category is in use",
                "marker_count": marker_count,
                "slug": category.slug,
            },
        )

    await session.delete(category)
    await session.commit()
    log.info("marker_category_deleted", id=category_id, slug=category.slug)
