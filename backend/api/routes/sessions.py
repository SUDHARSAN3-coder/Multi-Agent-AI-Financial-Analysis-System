from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy.orm import Session, selectinload

from backend.database.connection import get_db
from backend.models import ResearchSession
from backend.schemas.session import SessionCreate, SessionRead, SessionUpdate

router = APIRouter(prefix="/sessions", tags=["Research Sessions"])

@router.post("", response_model=SessionRead, status_code=status.HTTP_201_CREATED)
def create_session(payload: SessionCreate, db: Session = Depends(get_db)):
    item = ResearchSession(name=payload.name.strip(), description=payload.description)
    db.add(item)
    db.commit()
    db.refresh(item)
    return item

@router.get("", response_model=list[SessionRead])
def list_sessions(db: Session = Depends(get_db)):
    return db.query(ResearchSession).order_by(ResearchSession.updated_at.desc()).all()

@router.get("/{session_id}", response_model=SessionRead)
def get_session(session_id: str, db: Session = Depends(get_db)):
    item = db.get(ResearchSession, session_id)
    if item is None:
        raise HTTPException(status_code=404, detail="Research session not found")
    return item

@router.patch("/{session_id}", response_model=SessionRead)
def update_session(session_id: str, payload: SessionUpdate, db: Session = Depends(get_db)):
    item = db.get(ResearchSession, session_id)
    if item is None:
        raise HTTPException(status_code=404, detail="Research session not found")
    for key, value in payload.model_dump(exclude_unset=True).items():
        if key == "name" and value is not None:
            value = value.strip()
        setattr(item, key, value)
    db.commit()
    db.refresh(item)
    return item

@router.delete("/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_session(session_id: str, db: Session = Depends(get_db)):
    item = db.query(ResearchSession).options(selectinload(ResearchSession.documents)).filter_by(id=session_id).first()
    if item is None:
        raise HTTPException(status_code=404, detail="Research session not found")
    db.delete(item)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
